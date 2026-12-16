"""Agent tools, built per request as closures over doc_id.

Descriptions come from the shared contract rather than from docstrings here, so this
backend and the TypeScript one describe the same tools to the model in the same words.
The signatures are checked against the contract at import time.

Unlike the TypeScript implementation, the argument-format hint stays: the Vercel AI SDK
for Python replaces malformed tool-call argument JSON with ``{}``, so the model has to be
told to keep MJML on one line. That was measured to be unnecessary on the TypeScript SDK,
which parses streamed arguments incrementally — see ``docs/agent-contract.md``.
"""

from __future__ import annotations

import asyncio
import base64
import functools
import json
import os
import re
import uuid
from dataclasses import dataclass
from typing import Protocol

import ai
import openai

import db
import links
import mjml_compile
import mjml_doc
from contract import load_contract

CONTRACT = load_contract()

_openai_client: openai.AsyncOpenAI | None = None


def _openai() -> openai.AsyncOpenAI:
    global _openai_client
    if _openai_client is None:
        _openai_client = openai.AsyncOpenAI()
    return _openai_client


# Appended to the description of every tool that takes MJML. See the module docstring.
_ARGUMENT_FORMAT_HINT = (
    "\n\nPass MJML on a SINGLE line (no literal newlines) and write attributes with "
    "single quotes, e.g. background-color='#2e7d32', so the tool-call JSON stays valid."
)

_MJML_ARGUMENT_TOOLS = frozenset({"set_document", "set_section", "insert_section"})


def _described(name: str):
    """Decorator that sources the tool's description from the shared contract."""

    def decorate(fn):
        description = CONTRACT.description(name)
        if name in _MJML_ARGUMENT_TOOLS:
            description += _ARGUMENT_FORMAT_HINT
        fn.__doc__ = description
        return ai.tool(fn)

    return decorate


# When the argument JSON is invalid the SDK hands the tool empty values instead of
# failing, so a clear instruction is the only way for the model to recover.
_EMPTY_ARG_HINT = (
    "ERROR: argument arrived empty — the tool call JSON was invalid. Retry the call, "
    "passing MJML on a SINGLE line (no literal newlines) and with single-quoted "
    "attributes, e.g. <mj-section css-class='sec-x' background-color='#2e7d32'>...</mj-section>."
)


# For every Supabase and mjml call: both are synchronous (mjml is a subprocess of up to
# 30s), and on the event loop they would stall every other open chat stream.
_blocking = asyncio.to_thread


# A comment, or a tag with its quoted values, so that <!-- inside a value starts no comment.
_TOKEN = re.compile(
    r"""<!--.*?(?:-->|\Z)|<([a-z][^\s/>]*)(?:[^>"']|"[^"]*"|'[^']*')*""", re.I | re.S
)


def _count_tag(mjml: str, tag: str) -> int:
    # A tag inside a comment is not an element; counting it would let a write that removes
    # the comment add a real one unnoticed.
    return sum(1 for m in _TOKEN.finditer(mjml) if m[1] and m[1].lower() == tag)


def _added_uneditable_tags(before: str, after: str) -> list[str]:
    """Tags the editor cannot edit that a write adds; ones already in the document stay."""
    return [
        tag for tag in CONTRACT.uneditable_tags if _count_tag(after, tag) > _count_tag(before, tag)
    ]


async def _validated_save(doc_id: str, before: str, mjml: str) -> str:
    """Compiles the whole document and saves only if it is valid."""
    # Only a write that breaks the document: one stored that way stays editable.
    if mjml_doc.is_mjml_document(before) and not mjml_doc.is_mjml_document(mjml):
        return f"ERROR: {mjml_doc.NOT_MJML_DOCUMENT} The document was NOT saved."
    added = _added_uneditable_tags(before, mjml)
    if added:
        tags = ", ".join(f"<{tag}>" for tag in added)
        return (
            f"ERROR: {tags} cannot be used — the visual editor cannot edit it. "
            "The document was NOT saved."
        )
    ok, result = await _blocking(mjml_compile.compile_mjml, mjml)
    if not ok:
        return f"ERROR: MJML validation failed — document was NOT saved:\n{result}"
    # On the compiled email, where MJML has joined a navbar's base-url to its links. The
    # previous document is compiled only when something is found, to refuse only additions.
    schemes = CONTRACT.link_schemes
    found = await _blocking(links.unsafe_markup, result, schemes)
    if found:
        was_ok, previous = await _blocking(mjml_compile.compile_mjml, before)
        known = await _blocking(links.unsafe_markup, previous, schemes) if was_ok else []
        added = links.added_items(found, known)
        if added:
            return (
                f"ERROR: {links.describe_items(added)} cannot be in an email — only "
                f"{', '.join(schemes)} links or ones without a scheme, and no scripts, event "
                "handlers, frames, embeds, SVG or MathML. The document was NOT saved."
            )
    await _blocking(db.set_document_mjml, doc_id, mjml)
    return "OK, saved."


async def _prune_orphaned_comments(doc_id: str, saved_mjml: str) -> str:
    """Deletes comments left pointing at sections the document no longer contains.

    Called after the two writes that can drop a section — set_document, which reassigns
    every id, and remove_section. set_section forces the target id onto its replacement
    and insert_section only adds, so neither can orphan anything.
    """
    live = {
        section["section_id"]
        for section in mjml_doc.list_sections(saved_mjml)
        if section["section_id"] != "?"
    }
    comments = await _blocking(db.list_comments, doc_id)
    orphans = [c for c in comments if c["section_id"] not in live]
    if not orphans:
        return ""
    for orphan in orphans:
        await _blocking(db.delete_comment, orphan["id"])
    return f" Removed {len(orphans)} comment(s) whose section no longer exists."


@dataclass(frozen=True)
class EmailVisualReviewRequest:
    document_id: str
    mjml: str
    html: str


class EmailVisualReviewer(Protocol):
    """Port counterpart of ``EmailVisualReviewer`` in ``packages/agent-core``: renders and
    critiques the current email, returning plain text for the editing agent."""

    async def review(self, request: EmailVisualReviewRequest) -> str: ...


def build_tools(
    doc_id: str, visual_reviewer: EmailVisualReviewer | None = None
) -> list[ai.AgentTool]:
    writing = asyncio.Lock()

    def in_order(write):
        """Runs the document's writes one after another.

        A model can ask for several in one step and the SDK starts them together; each reads
        the whole document and saves it whole, so one that read before another saved would
        undo it while both answered "OK, saved."
        """

        @functools.wraps(write)
        async def locked(*args, **kwargs):
            async with writing:
                return await write(*args, **kwargs)

        return locked

    @_described("get_document")
    async def get_document() -> str:
        mjml = await _blocking(db.get_document_mjml, doc_id)
        sections = json.dumps(mjml_doc.list_sections(mjml), ensure_ascii=False)
        return f"SECTIONS: {sections}\n\nMJML:\n{mjml}"

    @_described("get_section")
    async def get_section(section_id: str) -> str:
        mjml = await _blocking(db.get_document_mjml, doc_id)
        section = mjml_doc.get_section(mjml, section_id)
        return section or f"ERROR: no section with id '{section_id}'"

    @_described("set_document")
    @in_order
    async def set_document(mjml: str = "", confirm_full_rewrite: bool = False) -> str:
        if not mjml.strip():
            return _EMPTY_ARG_HINT
        # ensure_section_ids only fills in ids that are missing; it never preserves the
        # ones the document had. A rewrite therefore renumbers every section and detaches
        # every comment anchored to it, and the model reaches for this tool out of habit
        # after an edit it has already saved.
        before = await _blocking(db.get_document_mjml, doc_id)
        existing = [
            section["section_id"]
            for section in mjml_doc.list_sections(before)
            if section["section_id"] != "?"
        ]
        if existing and not confirm_full_rewrite:
            # Resolved comments are deleted too, so they are counted: "0 open" would read as
            # nothing to lose.
            anchored = await _blocking(db.list_comments, doc_id)
            open_count = sum(1 for comment in anchored if comment["status"] == "open")
            return (
                f"ERROR: this document already has {len(existing)} section(s) "
                f"({', '.join(existing)}). Replacing the whole document reassigns every id "
                f"and deletes the {len(anchored)} comment(s) anchored to them ({open_count} "
                f"open, {len(anchored) - open_count} resolved). For a "
                "targeted change use set_section, insert_section or remove_section. If the "
                "user really asked for the email to be rebuilt from scratch, call this "
                "again with confirm_full_rewrite: true."
            )
        try:
            saved = mjml_doc.ensure_section_ids(mjml)
        except mjml_doc.MjmlDocumentError as error:
            return f"ERROR: {error}"
        result = await _validated_save(doc_id, before, saved)
        if not result.startswith("OK"):
            return result
        return f"{result}{await _prune_orphaned_comments(doc_id, saved)}"

    @_described("set_section")
    @in_order
    async def set_section(section_id: str = "", mjml: str = "") -> str:
        if not section_id.strip() or not mjml.strip():
            return _EMPTY_ARG_HINT
        doc = await _blocking(db.get_document_mjml, doc_id)
        try:
            updated = mjml_doc.replace_section(doc, section_id, mjml)
        except mjml_doc.MjmlDocumentError as error:
            return f"ERROR: {error}"
        if updated is None:
            return f"ERROR: no section with id '{section_id}'"
        return await _validated_save(doc_id, doc, updated)

    @_described("insert_section")
    @in_order
    async def insert_section(mjml: str = "", after_section_id: str | None = None) -> str:
        if not mjml.strip():
            return _EMPTY_ARG_HINT
        doc = await _blocking(db.get_document_mjml, doc_id)
        try:
            updated, section_id = mjml_doc.insert_section(doc, mjml, after_section_id)
        except mjml_doc.MjmlDocumentError as error:
            return f"ERROR: {error}"
        result = await _validated_save(doc_id, doc, updated)
        return f"{result} New section: {section_id}" if result.startswith("OK") else result

    @_described("remove_section")
    @in_order
    async def remove_section(section_id: str) -> str:
        doc = await _blocking(db.get_document_mjml, doc_id)
        updated = mjml_doc.remove_section(doc, section_id)
        if updated is None:
            return f"ERROR: no section with id '{section_id}'"
        result = await _validated_save(doc_id, doc, updated)
        if not result.startswith("OK"):
            return result
        # A section removed on request takes its comments with it — the same rule as a
        # rewrite, reached from the other direction.
        return f"{result}{await _prune_orphaned_comments(doc_id, updated)}"

    @_described("generate_image")
    async def generate_image(prompt: str, size: str = "1536x1024") -> str:
        # Image mode is explicit. The spike inferred "placeholder" from a missing
        # OPENAI_API_KEY, so a misconfigured deployment silently began paying for the
        # most expensive call in the system.
        if os.environ.get("IMAGE_MODE", "placeholder") != "generate":
            try:
                width, height = (int(part) for part in size.lower().split("x", 1))
            except ValueError:
                width, height = 1536, 1024
            seed = uuid.uuid5(uuid.NAMESPACE_URL, prompt).hex[:12]
            return f"https://picsum.photos/seed/{seed}/{width}/{height}"

        result = await _openai().images.generate(
            model=os.environ.get("IMAGE_MODEL", "gpt-image-2"),
            prompt=prompt,
            size=size,
            quality=os.environ.get("IMAGE_QUALITY", "low"),
        )
        data = base64.b64decode(result.data[0].b64_json)
        return await _blocking(db.upload_image, f"{doc_id}/{uuid.uuid4().hex}.png", data)

    @_described("list_open_comments")
    async def list_open_comments() -> str:
        comments = await _blocking(db.list_open_comments, doc_id)
        if not comments:
            return "No open comments."
        return json.dumps(comments, ensure_ascii=False, default=str)

    @_described("resolve_comment")
    async def resolve_comment(comment_id: str) -> str:
        # db.resolve_comment closes any id; one from another document, or already resolved,
        # must not be closed from this one.
        open_comments = await _blocking(db.list_open_comments, doc_id)
        if not any(c["id"] == comment_id for c in open_comments):
            return f"ERROR: no open comment with id '{comment_id}' on this document"
        await _blocking(db.resolve_comment, comment_id)
        return "OK"

    tools = [
        get_document,
        get_section,
        set_document,
        set_section,
        insert_section,
        remove_section,
        generate_image,
        list_open_comments,
        resolve_comment,
    ]

    # Optional, as in the TypeScript backend: without a reviewer the model is never
    # offered a tool that could only answer "not configured".
    if visual_reviewer is None:
        return tools

    @_described("inspect_rendered_email")
    async def inspect_rendered_email() -> str:
        try:
            mjml = await _blocking(db.get_document_mjml, doc_id)
            ok, result = await _blocking(mjml_compile.compile_mjml, mjml)
            if not ok:
                if result.startswith("ERROR:"):
                    # A compiler failure (a timeout) says nothing about the MJML; reported
                    # as invalid, it sends the model rewriting a valid email.
                    return f"ERROR: could not render the email: {result[6:].strip()}"
                return f"ERROR: MJML validation failed — cannot render preview:\n{result}"
            return await visual_reviewer.review(
                EmailVisualReviewRequest(document_id=doc_id, mjml=mjml, html=result)
            )
        except Exception as error:
            return f"ERROR: {_error_message(error)}"

    return [*tools, inspect_rendered_email]


def _error_message(error: Exception) -> str:
    """A short message for the model: never empty, and not a client library's raw dict."""
    message = getattr(error, "message", None) or str(error)
    return (message.strip() or type(error).__name__)[:300]


class _ContractCheckReviewer:
    """Stand-in so the contract check sees the optional tool too."""

    async def review(self, request: EmailVisualReviewRequest) -> str:
        return ""


def _implemented_signatures() -> dict[str, set[str]]:
    """Argument names of each tool, for the contract check below."""
    import inspect

    return {
        tool.name: set(inspect.signature(tool.fn).parameters)
        for tool in build_tools("contract-check", _ContractCheckReviewer())
    }


# Fails at import rather than at the first agent turn if a signature has drifted.
CONTRACT.check_signatures(_implemented_signatures())
