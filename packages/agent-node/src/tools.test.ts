import type {
  CommentStore,
  CommentTarget,
  DocumentPatch,
  DocumentStore,
  EmailDocument,
  GenerateImageRequest,
  ImageProvider,
  EmailVisualReviewRequest,
  EmailVisualReviewer,
  SectionComment,
} from "@mjml-agent-editor/core";
import { beforeEach, describe, expect, it } from "vitest";

import { createMjmlCompiler } from "./mjml-compiler.js";
import { createAgentTools, type AgentTools } from "./tools.js";

const DOCUMENT_ID = "doc-1";

const VALID_DOC = `<mjml><mj-body>
<mj-section css-class="sec-aaa"><mj-column><mj-text>Welcome</mj-text></mj-column></mj-section>
<mj-section css-class="sec-bbb"><mj-column><mj-button>Buy</mj-button></mj-column></mj-section>
</mj-body></mjml>`;

class InMemoryDocuments implements DocumentStore {
  saveCount = 0;
  constructor(private document: EmailDocument) {}

  get(documentId: string): Promise<EmailDocument> {
    if (documentId !== this.document.id) return Promise.reject(new Error("unknown document"));
    return Promise.resolve(this.document);
  }

  save(documentId: string, patch: DocumentPatch): Promise<void> {
    if (documentId !== this.document.id) return Promise.reject(new Error("unknown document"));
    this.saveCount++;
    this.document = { ...this.document, ...patch, updatedAt: "2026-01-01T00:00:00Z" };
    return Promise.resolve();
  }

  get mjml(): string {
    return this.document.mjml;
  }
}

class InMemoryComments implements CommentStore {
  resolved: string[] = [];
  constructor(private comments: SectionComment[] = []) {}

  list(): Promise<SectionComment[]> {
    return Promise.resolve(this.comments);
  }

  listOpen(documentId: string): Promise<SectionComment[]> {
    return Promise.resolve(
      this.comments.filter(
        (comment) => comment.documentId === documentId && comment.status === "open",
      ),
    );
  }

  add(documentId: string, target: CommentTarget, body: string): Promise<void> {
    this.comments.push({
      id: `c${this.comments.length + 1}`,
      documentId,
      body,
      status: "open",
      createdAt: "2026-01-01T00:00:00Z",
      ...target,
    });
    return Promise.resolve();
  }

  resolve(commentId: string): Promise<void> {
    this.resolved.push(commentId);
    const comment = this.comments.find((candidate) => candidate.id === commentId);
    if (comment)
      this.comments = this.comments.map((c) =>
        c.id === commentId ? { ...c, status: "resolved" } : c,
      );
    return Promise.resolve();
  }

  remove(commentId: string): Promise<void> {
    this.removed.push(commentId);
    this.comments = this.comments.filter((candidate) => candidate.id !== commentId);
    return Promise.resolve();
  }

  removed: string[] = [];

  get ids(): string[] {
    return this.comments.map((comment) => comment.id);
  }
}

/** A store from a host that never implemented the optional delete. */
class CommentsWithoutRemove extends InMemoryComments {
  override remove = undefined as unknown as (commentId: string) => Promise<void>;
}

class StubImages implements ImageProvider {
  requests: GenerateImageRequest[] = [];
  generate(request: GenerateImageRequest): Promise<string> {
    this.requests.push(request);
    return Promise.resolve(`https://images.test/${request.size}.png`);
  }
}

class StubVisualReviewer implements EmailVisualReviewer {
  requests: EmailVisualReviewRequest[] = [];
  review(request: EmailVisualReviewRequest): Promise<string> {
    this.requests.push(request);
    return Promise.resolve("VISUAL REVIEW: CTA is clear.");
  }
}

/** The SDK passes call metadata the tools here never read. */
const CALL_OPTIONS = { toolCallId: "test-call", messages: [] } as never;

function run<Name extends keyof AgentTools>(
  tools: AgentTools,
  name: Name,
  input: unknown,
): Promise<string> {
  const execute = (tools[name] as { execute?: (input: never, options: never) => unknown }).execute;
  if (!execute) throw new Error(`tool ${String(name)} has no execute`);
  return Promise.resolve(execute(input as never, CALL_OPTIONS)) as Promise<string>;
}

function runNamed(
  tools: Record<string, { execute?: (input: never, options: never) => unknown }>,
  name: string,
  input: unknown,
): Promise<string> {
  const execute = tools[name]?.execute;
  if (!execute) throw new Error(`tool ${name} has no execute`);
  return Promise.resolve(execute(input as never, CALL_OPTIONS)) as Promise<string>;
}

describe("createMjmlCompiler", () => {
  const compiler = createMjmlCompiler();

  it("compiles a valid document", async () => {
    const result = await compiler.compile(VALID_DOC);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.html).toContain("<!doctype html>");
  });

  it("rejects an unknown element in strict mode", async () => {
    const result = await compiler.compile(`<mjml><mj-body><mj-bogus /></mj-body></mjml>`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toContain("mj-bogus");
  });

  it("does not leak the server's working directory into error text", async () => {
    const result = await compiler.compile(`<mjml><mj-body><mj-bogus /></mj-body></mjml>`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).not.toContain(process.cwd());
      expect(result.errors).toContain("document");
    }
  });
});

describe("agent tools", () => {
  let documents: InMemoryDocuments;
  let comments: InMemoryComments;
  let images: StubImages;
  let tools: AgentTools;

  beforeEach(() => {
    documents = new InMemoryDocuments({
      id: DOCUMENT_ID,
      name: "Test",
      mjml: VALID_DOC,
      projectData: null,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    comments = new InMemoryComments();
    images = new StubImages();
    tools = createAgentTools({
      documentId: DOCUMENT_ID,
      documents,
      comments,
      images,
      compiler: createMjmlCompiler(),
    });
  });

  describe("get_document", () => {
    it("returns the section list and the source", async () => {
      const output = await run(tools, "get_document", {});
      expect(output).toContain(`"section_id":"aaa"`);
      expect(output).toContain(`"section_id":"bbb"`);
      expect(output).toContain("MJML:\n<mjml>");
    });
  });

  describe("get_section", () => {
    it("returns one section", async () => {
      expect(await run(tools, "get_section", { section_id: "bbb" })).toContain("Buy");
    });

    it("reports an unknown id", async () => {
      expect(await run(tools, "get_section", { section_id: "zzz" })).toBe(
        "ERROR: no section with id 'zzz'",
      );
    });
  });

  describe("set_document", () => {
    const REBUILT = `<mjml><mj-body><mj-section><mj-column><mj-text>New</mj-text></mj-column></mj-section></mj-body></mjml>`;

    it("saves valid MJML and assigns missing section ids", async () => {
      const output = await run(tools, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: true,
      });
      expect(output).toContain("OK, saved.");
      expect(documents.mjml).toMatch(/css-class="sec-[0-9a-f]{8}"/);
    });

    it("refuses to save MJML that does not compile", async () => {
      const output = await run(tools, "set_document", {
        mjml: `<mjml><mj-body><mj-bogus /></mj-body></mjml>`,
        confirm_full_rewrite: true,
      });
      expect(output).toContain("validation failed");
      expect(documents.saveCount).toBe(0);
      expect(documents.mjml).toBe(VALID_DOC);
    });

    // The compiler accepts this, so without the check it would be stored.
    it("refuses a root that is never closed", async () => {
      const output = await run(tools, "set_document", {
        mjml: REBUILT.replace("</mjml>", ""),
        confirm_full_rewrite: true,
      });
      expect(output).toContain("not an MJML document");
      expect(output).toContain("NOT saved");
      expect(documents.saveCount).toBe(0);
    });

    it("rejects an empty argument", async () => {
      expect(
        await run(tools, "set_document", { mjml: "   ", confirm_full_rewrite: true }),
      ).toContain("was empty");
      expect(documents.saveCount).toBe(0);
    });

    /**
     * The behaviour this guard exists for: `ensureSectionIds` only fills in ids that are
     * missing, so a rewrite renumbers every section and detaches every comment. The model
     * reaches for this tool out of habit after an edit it has already saved.
     */
    it("refuses to replace a document that already has sections without confirmation", async () => {
      const output = await run(tools, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: false,
      });
      expect(output).toContain("ERROR:");
      expect(output).toContain("aaa");
      expect(output).toContain("bbb");
      expect(output).toContain("confirm_full_rewrite");
      expect(documents.saveCount).toBe(0);
      expect(documents.mjml).toBe(VALID_DOC);
    });

    it("says how many comments a rewrite would destroy, resolved ones included", async () => {
      await comments.add(DOCUMENT_ID, { sectionId: "aaa", objectId: null, objectLabel: null }, "x");
      await comments.add(DOCUMENT_ID, { sectionId: "bbb", objectId: null, objectLabel: null }, "y");
      await comments.resolve("c1");
      const output = await run(tools, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: false,
      });
      expect(output).toContain("2 comment(s) anchored to them (1 open, 1 resolved)");
    });

    it("creates from scratch without confirmation when there is nothing to lose", async () => {
      await run(tools, "remove_section", { section_id: "aaa" });
      await run(tools, "remove_section", { section_id: "bbb" });
      const output = await run(tools, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: false,
      });
      expect(output).toContain("OK, saved.");
    });

    it("deletes the comments a confirmed rewrite orphaned", async () => {
      await comments.add(DOCUMENT_ID, { sectionId: "aaa", objectId: null, objectLabel: null }, "x");
      await comments.add(DOCUMENT_ID, { sectionId: "bbb", objectId: null, objectLabel: null }, "y");

      const output = await run(tools, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: true,
      });

      expect(output).toContain("Removed 2 comment(s)");
      expect(comments.ids).toEqual([]);
      expect(comments.resolved).toEqual([]); // deleted, not marked answered
    });

    it("tells the caller when the host's store cannot delete", async () => {
      const withoutRemove = new CommentsWithoutRemove();
      await withoutRemove.add(
        DOCUMENT_ID,
        { sectionId: "aaa", objectId: null, objectLabel: null },
        "x",
      );
      const limited = createAgentTools({
        documentId: DOCUMENT_ID,
        documents,
        comments: withoutRemove,
        images,
        compiler: createMjmlCompiler(),
      });

      const output = await run(limited, "set_document", {
        mjml: REBUILT,
        confirm_full_rewrite: true,
      });

      expect(output).toContain("cannot delete them");
      expect(withoutRemove.ids).toEqual(["c1"]);
    });
  });

  describe("set_section", () => {
    it("replaces a section and keeps its id", async () => {
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section css-class="sec-wrong"><mj-column><mj-text>Changed</mj-text></mj-column></mj-section>`,
      });
      expect(output).toBe("OK, saved.");
      expect(documents.mjml).toContain("Changed");
      expect(documents.mjml).toContain(`sec-aaa`);
      expect(documents.mjml).not.toContain("sec-wrong");
    });

    it("edits a document stored without its closing tag", async () => {
      await documents.save(DOCUMENT_ID, { mjml: VALID_DOC.replace("</mjml>", "") });
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-text>Changed</mj-text></mj-column></mj-section>`,
      });
      expect(output).toBe("OK, saved.");
      expect(documents.mjml).toContain("Changed");
    });

    it("reports an unknown id without saving", async () => {
      const output = await run(tools, "set_section", {
        section_id: "zzz",
        mjml: `<mj-section><mj-column /></mj-section>`,
      });
      expect(output).toBe("ERROR: no section with id 'zzz'");
      expect(documents.saveCount).toBe(0);
    });

    it("reports a fragment that is not a single section", async () => {
      const output = await run(tools, "set_section", { section_id: "aaa", mjml: `<mj-column />` });
      expect(output).toContain("exactly one");
      expect(documents.saveCount).toBe(0);
    });
    it("refuses a table, which the editor cannot edit", async () => {
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-table><tr><td>Mug</td><td>£12</td></tr></mj-table></mj-column></mj-section>`,
      });
      expect(output).toMatch(/^ERROR: <mj-table> cannot be used/);
      expect(documents.saveCount).toBe(0);
    });

    it("refuses a link a mail client or the preview could run", async () => {
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-text><a href="javascript:alert(1)">Hi</a></mj-text></mj-column></mj-section>`,
      });
      expect(output).toMatch(/^ERROR: "javascript:alert\(1\)" cannot be in an email/);
      expect(documents.saveCount).toBe(0);
    });

    it("refuses a navbar link made unsafe by a base-url from the head", async () => {
      await documents.save(DOCUMENT_ID, {
        mjml: VALID_DOC.replace(
          "<mj-body>",
          `<mj-head><mj-attributes><mj-class name="nav" base-url="javascript" /></mj-attributes></mj-head><mj-body>`,
        ),
      });
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-navbar mj-class="nav"><mj-navbar-link href=":alert(1)">Go</mj-navbar-link></mj-navbar></mj-column></mj-section>`,
      });
      expect(output).toMatch(/^ERROR: "javascript:alert\(1\)" cannot be in an email/);
      expect(documents.saveCount).toBe(1);
    });

    it("refuses an event handler inside a text", async () => {
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-text><img src="x" onerror="alert(1)"></mj-text></mj-column></mj-section>`,
      });
      expect(output).toMatch(/^ERROR: "onerror" cannot be in an email/);
      expect(documents.saveCount).toBe(0);
    });

    it("still saves an email whose existing unsafe link holds an entity out of range", async () => {
      await documents.save(DOCUMENT_ID, {
        mjml: VALID_DOC.replace("Welcome", `<a href="https://a.com/&#99999999;">Welcome</a>`),
      });
      const output = await run(tools, "remove_section", { section_id: "bbb" });
      expect(output).toMatch(/^OK/);
    });

    it("leaves a document its existing unsafe link, so edits elsewhere still save", async () => {
      const old = `<mj-section css-class="sec-ccc"><mj-column><mj-button href="javascript:x()">Old</mj-button></mj-column></mj-section>`;
      await documents.save(DOCUMENT_ID, {
        mjml: VALID_DOC.replace("</mj-body>", `${old}</mj-body>`),
      });
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-text>Changed</mj-text></mj-column></mj-section>`,
      });
      expect(output).toBe("OK, saved.");
    });

    it("leaves a document its existing table, so edits elsewhere still save", async () => {
      const table = `<mj-section css-class="sec-ccc"><mj-column><mj-table><tr><td>1</td></tr></mj-table></mj-column></mj-section>`;
      await documents.save(DOCUMENT_ID, {
        mjml: VALID_DOC.replace("</mj-body>", `${table}</mj-body>`),
      });
      const output = await run(tools, "set_section", {
        section_id: "aaa",
        mjml: `<mj-section><mj-column><mj-text>Changed</mj-text></mj-column></mj-section>`,
      });
      expect(output).toBe("OK, saved.");
    });
  });

  describe("insert_section", () => {
    it("inserts after the anchor and reports the new id", async () => {
      const output = await run(tools, "insert_section", {
        mjml: `<mj-section><mj-column><mj-text>Mid</mj-text></mj-column></mj-section>`,
        after_section_id: "aaa",
      });
      expect(output).toMatch(/^OK, saved\. New section: [0-9a-f]{8}$/);
      expect(documents.mjml.indexOf("Mid")).toBeGreaterThan(documents.mjml.indexOf("Welcome"));
      expect(documents.mjml.indexOf("Mid")).toBeLessThan(documents.mjml.indexOf("Buy"));
    });

    it("appends when no anchor is given", async () => {
      await run(tools, "insert_section", {
        mjml: `<mj-section><mj-column><mj-text>Tail</mj-text></mj-column></mj-section>`,
        after_section_id: null,
      });
      expect(documents.mjml.indexOf("Tail")).toBeGreaterThan(documents.mjml.indexOf("Buy"));
    });
  });

  describe("remove_section", () => {
    it("removes a section", async () => {
      expect(await run(tools, "remove_section", { section_id: "aaa" })).toBe("OK, saved.");
      expect(documents.mjml).not.toContain("Welcome");
      expect(documents.mjml).toContain("Buy");
    });

    it("takes that section's comments with it and leaves the others alone", async () => {
      await comments.add(DOCUMENT_ID, { sectionId: "aaa", objectId: null, objectLabel: null }, "x");
      await comments.add(DOCUMENT_ID, { sectionId: "bbb", objectId: null, objectLabel: null }, "y");

      const output = await run(tools, "remove_section", { section_id: "aaa" });

      expect(output).toContain("Removed 1 comment(s)");
      expect(comments.ids).toEqual(["c2"]);
    });

    it("reports an unknown id without saving", async () => {
      expect(await run(tools, "remove_section", { section_id: "zzz" })).toBe(
        "ERROR: no section with id 'zzz'",
      );
      expect(documents.saveCount).toBe(0);
    });
  });

  describe("writes asked for in one step", () => {
    // The SDK starts them together, so each would otherwise read the email before the others
    // had saved theirs.
    it("keeps every edit", async () => {
      const section = (text: string) =>
        `<mj-section><mj-column><mj-text>${text}</mj-text></mj-column></mj-section>`;

      const results = await Promise.all([
        run(tools, "set_section", { section_id: "aaa", mjml: section("First") }),
        run(tools, "insert_section", { mjml: section("Added"), after_section_id: "aaa" }),
        run(tools, "remove_section", { section_id: "bbb" }),
      ]);

      for (const result of results) expect(result).toMatch(/^OK, saved/);
      expect(documents.mjml).toContain("First");
      expect(documents.mjml).toContain("Added");
      expect(documents.mjml).not.toContain("Buy");
    });

    it("goes on to the next one after a write fails", async () => {
      const save = documents.save.bind(documents);
      documents.save = () => {
        documents.save = save;
        return Promise.reject(new Error("store offline"));
      };

      const results = await Promise.all([
        run(tools, "remove_section", { section_id: "aaa" }),
        run(tools, "remove_section", { section_id: "bbb" }),
      ]);

      expect(results).toEqual(["ERROR: store offline", "OK, saved."]);
      expect(documents.mjml).toContain("Welcome");
    });
  });

  it.each([
    ["set_document", {}],
    ["set_section", { section_id: "aaa" }],
    ["insert_section", {}],
  ] as const)("tells the model when its %s call arrived without mjml", async (name, input) => {
    expect(await run(tools, name, input)).toMatch(/^ERROR: `mjml` was empty or cut off/);
    expect(documents.saveCount).toBe(0);
  });

  describe("generate_image", () => {
    it("delegates to the provider and scopes the request to the document", async () => {
      const url = await run(tools, "generate_image", { prompt: "a hero", size: "1536x1024" });
      expect(url).toBe("https://images.test/1536x1024.png");
      expect(images.requests).toEqual([
        { prompt: "a hero", size: "1536x1024", documentId: DOCUMENT_ID },
      ]);
    });

    it("surfaces a provider failure as a tool error rather than throwing", async () => {
      const failing = createAgentTools({
        documentId: DOCUMENT_ID,
        documents,
        comments,
        images: { generate: () => Promise.reject(new Error("quota exceeded")) },
        compiler: createMjmlCompiler(),
      });
      expect(await run(failing, "generate_image", { prompt: "x", size: "1024x1024" })).toBe(
        "ERROR: quota exceeded",
      );
    });
  });

  describe("inspect_rendered_email", () => {
    it("is omitted when visual review is not configured", () => {
      expect("inspect_rendered_email" in tools).toBe(false);
    });

    it("compiles the current document and delegates to the visual reviewer", async () => {
      const visualReviewer = new StubVisualReviewer();
      const visualTools = createAgentTools({
        documentId: DOCUMENT_ID,
        documents,
        comments,
        images,
        compiler: createMjmlCompiler(),
        visualReviewer,
      });

      const output = await runNamed(visualTools, "inspect_rendered_email", {});

      expect(output).toBe("VISUAL REVIEW: CTA is clear.");
      expect(visualReviewer.requests).toHaveLength(1);
      expect(visualReviewer.requests[0]?.documentId).toBe(DOCUMENT_ID);
      expect(visualReviewer.requests[0]?.mjml).toBe(VALID_DOC);
      expect(visualReviewer.requests[0]?.html).toContain("<!doctype html>");
    });

    it("does not call the visual reviewer when the document no longer compiles", async () => {
      const badDocuments = new InMemoryDocuments({
        id: DOCUMENT_ID,
        name: "Bad",
        mjml: `<mjml><mj-body><mj-bogus /></mj-body></mjml>`,
        projectData: null,
        updatedAt: "2026-01-01T00:00:00Z",
      });
      const visualReviewer = new StubVisualReviewer();
      const visualTools = createAgentTools({
        documentId: DOCUMENT_ID,
        documents: badDocuments,
        comments,
        images,
        compiler: createMjmlCompiler(),
        visualReviewer,
      });

      const output = await runNamed(visualTools, "inspect_rendered_email", {});

      expect(output).toContain("cannot render preview");
      expect(visualReviewer.requests).toEqual([]);
    });
  });

  describe("comments", () => {
    it("reports when there are none", async () => {
      expect(await run(tools, "list_open_comments", {})).toBe("No open comments.");
    });

    it("returns open comments in the wire shape the prompt describes", async () => {
      await comments.add(
        DOCUMENT_ID,
        { sectionId: "aaa", objectId: "o1", objectLabel: "Button" },
        "make it green",
      );
      const output = JSON.parse(await run(tools, "list_open_comments", {}));
      expect(output).toEqual([
        {
          id: "c1",
          section_id: "aaa",
          object_id: "o1",
          object_label: "Button",
          body: "make it green",
        },
      ]);
    });

    it("hides resolved comments", async () => {
      await comments.add(DOCUMENT_ID, { sectionId: "aaa", objectId: null, objectLabel: null }, "x");
      await run(tools, "resolve_comment", { comment_id: "c1" });
      expect(comments.resolved).toEqual(["c1"]);
      expect(await run(tools, "list_open_comments", {})).toBe("No open comments.");
    });

    it("refuses a comment that is already resolved", async () => {
      await comments.add(DOCUMENT_ID, { sectionId: "aaa", objectId: null, objectLabel: null }, "x");
      await run(tools, "resolve_comment", { comment_id: "c1" });

      const output = await run(tools, "resolve_comment", { comment_id: "c1" });

      expect(output).toBe("ERROR: no open comment with id 'c1' on this document");
      expect(comments.resolved).toEqual(["c1"]);
    });

    it("refuses a comment on another document", async () => {
      await comments.add("doc-2", { sectionId: "aaa", objectId: null, objectLabel: null }, "x");

      const output = await run(tools, "resolve_comment", { comment_id: "c1" });

      expect(output).toBe("ERROR: no open comment with id 'c1' on this document");
      expect(comments.resolved).toEqual([]);
    });
  });
});
