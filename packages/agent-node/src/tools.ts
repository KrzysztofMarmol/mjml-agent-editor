/**
 * The agent tools, ported from the spike's `agent/tools.py`.
 *
 * Names, descriptions and argument schemas are not written here — they come from
 * `@mjml-agent-editor/core`, so this file supplies behaviour only. That is what makes
 * the Python backend a second implementation of one contract rather than a fork.
 *
 * Every tool returns a plain string, matching the spike. Tool results are model input,
 * and a short sentence the model can act on beats a structured payload it has to
 * interpret — especially for failures, where the string tells it what to do next.
 */

import {
  LINK_SCHEMES,
  MjmlDocumentError,
  NOT_MJML_DOCUMENT,
  addedItems,
  addedUneditableTags,
  describeItems,
  unsafeMarkup,
  TOOLS,
  ensureSectionIds,
  getSection,
  insertSection,
  isMjmlDocument,
  listSections,
  removeSection,
  replaceSection,
  type CommentStore,
  type DocumentStore,
  type EmailVisualReviewer,
  type ImageProvider,
  type ImageSize,
  type MjmlCompiler,
  type ToolName,
} from "@mjml-agent-editor/core";
import { jsonSchema, tool, type Tool } from "ai";

export interface AgentToolContext {
  /** Document every tool in this set operates on. Never taken from model input. */
  readonly documentId: string;
  readonly documents: DocumentStore;
  readonly comments: CommentStore;
  readonly images: ImageProvider;
  readonly compiler: MjmlCompiler;
  readonly visualReviewer?: EmailVisualReviewer;
}

interface SectionIdInput {
  section_id: string;
}
/** `mjml` is missing when the model's output limit cut the call off; nothing validates it. */
interface MjmlInput {
  mjml?: string;
  /**
   * Required rather than optional, because every property of every tool schema is: strict
   * tool use rejects a schema whose `required` does not list them all, and
   * `agent-core/src/tools.test.ts` pins that invariant. Making the model state its intent on
   * every call is the better shape anyway.
   */
  confirm_full_rewrite: boolean;
}
interface SetSectionInput {
  section_id: string;
  mjml?: string;
}
interface InsertSectionInput {
  mjml?: string;
  after_section_id: string | null;
}
interface GenerateImageInput {
  prompt: string;
  size: string;
}
interface ResolveCommentInput {
  comment_id: string;
}

/**
 * The shared schema is a plain JSON Schema object; `jsonSchema` wants the library's
 * own JSONSchema7 type. The shapes agree — `src/tools.test.ts` in agent-core pins the
 * structure — so the cast is a type-system formality, not a claim about runtime.
 */
type AgentTool = Tool<any, string>;
type BaseToolName = Exclude<ToolName, "inspect_rendered_email">;

export type AgentTools = Record<BaseToolName, AgentTool> & {
  inspect_rendered_email?: AgentTool;
};

function schemaOf<Input>(name: ToolName) {
  return jsonSchema<Input>(TOOLS[name].inputSchema as never);
}

function describeError(error: unknown): string {
  if (error instanceof MjmlDocumentError) return `ERROR: ${error.message}`;
  if (error instanceof Error) return `ERROR: ${error.message}`;
  return `ERROR: ${String(error)}`;
}

export function createAgentTools(context: AgentToolContext): AgentTools {
  const { documentId, documents, comments, images, compiler, visualReviewer } = context;

  const currentMjml = async (): Promise<string> => (await documents.get(documentId)).mjml;

  /**
   * Compiles before persisting, so an invalid document is never written. The model
   * sees the compiler output and can correct itself; the spike relied on this and it
   * is the main reason the agent rarely leaves a document broken. A tag the editor cannot
   * edit is refused before that, when the write adds one (`addedUneditableTags`). So is what
   * could run in the compiled email (`unsafeMarkup`), when the write adds it: the previous
   * document is compiled for that only when something is found. Nor may a write break the
   * document itself, which the compiler allows by accepting a root never closed; as with the
   * other two, a document already stored that way stays editable.
   */
  const saveValidated = async (before: string, mjml: string): Promise<string> => {
    if (isMjmlDocument(before) && !isMjmlDocument(mjml)) {
      return `ERROR: ${NOT_MJML_DOCUMENT} The document was NOT saved.`;
    }
    const added = addedUneditableTags(before, mjml);
    if (added.length > 0) {
      const tags = added.map((tag) => `<${tag}>`).join(", ");
      return `ERROR: ${tags} cannot be used — the visual editor cannot edit it. The document was NOT saved.`;
    }
    const result = await compiler.compile(mjml);
    if (!result.ok) {
      return `ERROR: MJML validation failed — document was NOT saved:\n${result.errors}`;
    }
    const found = unsafeMarkup(result.html);
    if (found.length > 0) {
      const previous = await compiler.compile(before);
      const added = addedItems(found, previous.ok ? unsafeMarkup(previous.html) : []);
      if (added.length > 0) {
        return `ERROR: ${describeItems(added)} cannot be in an email — only ${LINK_SCHEMES.join(", ")} links or ones without a scheme, and no scripts, event handlers, frames, embeds, SVG or MathML. The document was NOT saved.`;
      }
    }
    await documents.save(documentId, { mjml });
    return "OK, saved.";
  };

  /**
   * Deletes comments left pointing at sections the document no longer contains.
   *
   * Called after the two writes that can drop a section — `set_document`, which reassigns
   * every id, and `remove_section`. `set_section` forces the target id onto its replacement
   * and `insert_section` only adds, so neither can orphan anything and neither pays for the
   * extra read.
   *
   * Not folded into `saveValidated` for that reason: it would put a comment listing on every
   * write to save work on two of them.
   */
  const pruneOrphanedComments = async (savedMjml: string): Promise<string> => {
    const live = new Set(
      listSections(savedMjml)
        .map((section) => section.sectionId)
        .filter((id): id is string => id !== null),
    );
    const orphans = (await comments.list(documentId)).filter(
      (comment) => !live.has(comment.sectionId),
    );
    if (orphans.length === 0) return "";

    // A host whose store cannot delete says so rather than leaving the caller to assume it
    // happened. Silence here is how the orphans got created in the first place.
    if (!comments.remove) {
      return ` ${orphans.length} comment(s) now point at sections that no longer exist; this host cannot delete them.`;
    }

    for (const orphan of orphans) await comments.remove(orphan.id);
    return ` Removed ${orphans.length} comment(s) whose section no longer exists.`;
  };

  let lastWrite: Promise<unknown> = Promise.resolve();
  /**
   * Runs the document's writes one after another. A model can ask for several in one step and
   * the SDK starts them together; each reads the whole document and saves it whole, so one
   * that read before another saved would undo it while both answered "OK, saved."
   */
  const inOrder = (write: () => Promise<string>): Promise<string> => {
    const result = lastWrite.then(write).catch(describeError);
    lastWrite = result;
    return result;
  };

  const tools: Record<BaseToolName, AgentTool> = {
    get_document: tool<Record<string, never>, string>({
      description: TOOLS.get_document.description,
      inputSchema: schemaOf<Record<string, never>>("get_document"),
      execute: async () => {
        const mjml = await currentMjml();
        const sections = listSections(mjml).map((section) => ({
          section_id: section.sectionId ?? "?",
          preview: section.preview,
        }));
        return `SECTIONS: ${JSON.stringify(sections)}\n\nMJML:\n${mjml}`;
      },
    }),

    get_section: tool<SectionIdInput, string>({
      description: TOOLS.get_section.description,
      inputSchema: schemaOf<SectionIdInput>("get_section"),
      execute: async ({ section_id }) => {
        const section = getSection(await currentMjml(), section_id);
        return section ?? `ERROR: no section with id '${section_id}'`;
      },
    }),

    set_document: tool<MjmlInput, string>({
      description: TOOLS.set_document.description,
      inputSchema: schemaOf<MjmlInput>("set_document"),
      execute: async ({ mjml, confirm_full_rewrite }) => {
        if (!mjml?.trim())
          return "ERROR: `mjml` was empty or cut off — pass the complete document.";
        return inOrder(async () => {
          // The guard exists because `ensureSectionIds` only fills in ids that are missing;
          // it never preserves the ones the document had. A rewrite therefore renumbers
          // every section and detaches every comment — and the model reaches for this tool
          // by habit after an edit it has already saved.
          const before = await currentMjml();
          const existing = listSections(before).filter((section) => section.sectionId !== null);
          if (existing.length > 0 && confirm_full_rewrite !== true) {
            // Resolved comments are deleted too, so they are counted: "0 open" would read as
            // nothing to lose.
            const anchored = await comments.list(documentId);
            const open = anchored.filter((comment) => comment.status === "open").length;
            const ids = existing.map((section) => section.sectionId).join(", ");
            return (
              `ERROR: this document already has ${existing.length} section(s) (${ids}). ` +
              "Replacing the whole document reassigns every id and deletes the " +
              `${anchored.length} comment(s) anchored to them (${open} open, ` +
              `${anchored.length - open} resolved). For a targeted change use ` +
              "set_section, insert_section or remove_section. If the user really asked for " +
              "the email to be rebuilt from scratch, call this again with " +
              "confirm_full_rewrite: true."
            );
          }

          const saved = ensureSectionIds(mjml);
          const result = await saveValidated(before, saved);
          if (!result.startsWith("OK")) return result;
          return `${result}${await pruneOrphanedComments(saved)}`;
        });
      },
    }),

    set_section: tool<SetSectionInput, string>({
      description: TOOLS.set_section.description,
      inputSchema: schemaOf<SetSectionInput>("set_section"),
      execute: async ({ section_id, mjml }) => {
        if (!mjml?.trim())
          return "ERROR: `mjml` was empty or cut off — pass one complete <mj-section>. Edit fewer sections at once.";
        return inOrder(async () => {
          const before = await currentMjml();
          const updated = replaceSection(before, section_id, mjml);
          if (updated === null) return `ERROR: no section with id '${section_id}'`;
          return await saveValidated(before, updated);
        });
      },
    }),

    insert_section: tool<InsertSectionInput, string>({
      description: TOOLS.insert_section.description,
      inputSchema: schemaOf<InsertSectionInput>("insert_section"),
      execute: async ({ mjml, after_section_id }) => {
        if (!mjml?.trim())
          return "ERROR: `mjml` was empty or cut off — pass one complete <mj-section>. Edit fewer sections at once.";
        return inOrder(async () => {
          const before = await currentMjml();
          const { mjml: updated, sectionId } = insertSection(before, mjml, after_section_id);
          const result = await saveValidated(before, updated);
          return result.startsWith("OK") ? `${result} New section: ${sectionId}` : result;
        });
      },
    }),

    remove_section: tool<SectionIdInput, string>({
      description: TOOLS.remove_section.description,
      inputSchema: schemaOf<SectionIdInput>("remove_section"),
      execute: async ({ section_id }) =>
        inOrder(async () => {
          const before = await currentMjml();
          const updated = removeSection(before, section_id);
          if (updated === null) return `ERROR: no section with id '${section_id}'`;
          const result = await saveValidated(before, updated);
          if (!result.startsWith("OK")) return result;
          // A section removed on request takes its comments with it — the same rule as a
          // rewrite, reached from the other direction.
          return `${result}${await pruneOrphanedComments(updated)}`;
        }),
    }),

    generate_image: tool<GenerateImageInput, string>({
      description: TOOLS.generate_image.description,
      inputSchema: schemaOf<GenerateImageInput>("generate_image"),
      execute: async ({ prompt, size }) => {
        try {
          return await images.generate({ prompt, size: size as ImageSize, documentId });
        } catch (error) {
          return describeError(error);
        }
      },
    }),

    list_open_comments: tool<Record<string, never>, string>({
      description: TOOLS.list_open_comments.description,
      inputSchema: schemaOf<Record<string, never>>("list_open_comments"),
      execute: async () => {
        const open = await comments.listOpen(documentId);
        if (open.length === 0) return "No open comments.";
        return JSON.stringify(
          open.map((comment) => ({
            id: comment.id,
            section_id: comment.sectionId,
            object_id: comment.objectId,
            object_label: comment.objectLabel,
            body: comment.body,
          })),
        );
      },
    }),

    resolve_comment: tool<ResolveCommentInput, string>({
      description: TOOLS.resolve_comment.description,
      inputSchema: schemaOf<ResolveCommentInput>("resolve_comment"),
      execute: async ({ comment_id }) => {
        try {
          // The store resolves any id it is given; a comment id read from another document,
          // or one already resolved, must not be closed from this one.
          const open = await comments.listOpen(documentId);
          if (!open.some((comment) => comment.id === comment_id)) {
            return `ERROR: no open comment with id '${comment_id}' on this document`;
          }
          await comments.resolve(comment_id);
          return "OK";
        } catch (error) {
          return describeError(error);
        }
      },
    }),
  };

  if (!visualReviewer) return tools;

  return {
    ...tools,
    inspect_rendered_email: tool<Record<string, never>, string>({
      description: TOOLS.inspect_rendered_email.description,
      inputSchema: schemaOf<Record<string, never>>("inspect_rendered_email"),
      execute: async () => {
        try {
          const mjml = await currentMjml();
          const result = await compiler.compile(mjml);
          if (!result.ok) {
            return `ERROR: MJML validation failed — cannot render preview:\n${result.errors}`;
          }
          return await visualReviewer.review({ documentId, mjml, html: result.html });
        } catch (error) {
          return describeError(error);
        }
      },
    }),
  };
}
