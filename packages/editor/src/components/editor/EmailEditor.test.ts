import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// GrapesJS does not start in jsdom, so the options are checked where they are written.
const source = readFileSync(new URL("./EmailEditor.tsx", import.meta.url), "utf8");

describe("GrapesJS options", () => {
  it("send nothing to app.grapesjs.com or cdnjs.cloudflare.com", () => {
    expect(source).toMatch(/^\s*telemetry: false,$/m);
    expect(source).toMatch(/^\s*cssIcons: "",$/m);
  });
});

describe("a comment's element label", () => {
  // Stored with the comment and read by the agent, so a translated editor must not change it.
  it("uses the element's own name, not labels.elementNames", () => {
    const body = source.match(/function objectLabel\([^)]*\)[^{]*\{[\s\S]*?\n\}/)?.[0];
    expect(body).toBeDefined();
    expect(body).not.toMatch(/labels/);
    expect(source).toMatch(/"mj-button": "Button"/);
  });
});
