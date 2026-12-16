# Editor package

The React MJML editor: GrapesJS canvas, agent chat panel, and comments pinned to elements
on the canvas.

## Entry points

| Import                                 | Contains                                                     | Notes                                                  |
| -------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| `@mjml-agent-editor/editor`            | stores, `EditorHeader`, `ChatPanel`, `CanvasComments`, types | Safe to import anywhere                                |
| `@mjml-agent-editor/editor/ui`         | the shadcn primitives and `cn`                               | Light; no canvas                                       |
| `@mjml-agent-editor/editor/canvas`     | `EmailEditor`, `blockProblems`                               | **Browser only** — GrapesJS touches `window` at import |
| `@mjml-agent-editor/editor/styles.css` | editor chrome stylesheet                                     | Import from your Tailwind entry                        |

The split is not cosmetic. With a single barrel, a layout file importing a tooltip provider
pulls `EmailEditor` — and therefore GrapesJS — into the server bundle, and the Next.js build
dies with `window is not defined` while prerendering an unrelated page. Load the canvas
through a client-only dynamic import:

```tsx
const EmailEditor = dynamic(
  () => import("@mjml-agent-editor/editor/canvas").then((m) => m.EmailEditor),
  { ssr: false },
);
```

## Theming

Every colour is a CSS custom property. Restyle the editor by redefining tokens; do not fork
the stylesheet:

```css
:root {
  --mjml-editor-panel: #14261f;
  --mjml-editor-accent: #f59e0b;
}
```

That covers the GrapesJS chrome _and_ the React components around it — the header, chat
panel and comment pins are classed against Tailwind names (`bg-panel`, `text-brand`) that
`styles.css` defines as aliases of the same tokens. Verified by overriding eleven tokens in
a running editor: the whole surface repainted, no component touched.

The full token list, with what each one is for, is the `:root` block at the top of
`src/components/editor/editor-theme.css`.

The canvas iframe is the one place this cannot reach — it has its own document, so the
agent's edit-pulse rules are injected by script. That injection reads
`--mjml-editor-accent` from the host document rather than carrying its own colour.

## Stylesheet wiring

The components are Tailwind-classed, and Tailwind only emits classes it can see. Point it at
the package from your CSS entry, or the editor renders unstyled with nothing in the build
warning about it:

```css
@import "grapesjs/dist/css/grapes.min.css";
@import "@mjml-agent-editor/editor/styles.css";
@source "../../node_modules/@mjml-agent-editor/editor/dist";
```

## Routing and branding

The package has no router dependency. `EditorHeader` takes a `homeLink` node, so a Next.js
host passes `<Link href="/">` and anything else passes an anchor.

`logo` works the same way. A brand mark belongs to the host, so the header renders whatever
node it is given and falls back to a generic envelope:

```tsx
<EditorHeader
  docId={id}
  api={api}
  openCount={n}
  logo={<img src="/logo.png" alt="" className="size-8" />}
/>
```

## Data access

Nothing here talks to a database. The host passes a `DocumentStore` and a `CommentStore`
(the same shapes the agent uses, from `@mjml-agent-editor/core`) and the components read
them through context:

```tsx
import { EditorStoreProvider } from "@mjml-agent-editor/editor";

<EditorStoreProvider stores={{ documents, comments }}>
  <EditorWorkspace docId={id} />
</EditorStoreProvider>;
```

In the spike every component imported `@/lib/documents`, which imported a Supabase client.
Adopting the editor meant adopting Supabase, and no component could be rendered without a
database behind it. `apps/example/lib/stores.ts` shows the Supabase wiring; anything
satisfying the two interfaces works, including an in-memory object.

Forgetting the provider throws with an explanation rather than failing on a null read.

### Images

The image picker — opened by double-clicking an image, from its toolbar, or from the
Settings panel — uploads to and picks from an optional `images` library. Where the files
live is up to the host: S3, R2, a CDN.

```tsx
const images: ImageLibrary = {
  list: () => fetch("/api/images").then((r) => r.json()), // { images, quota? }
  upload: (file) => fetch("/api/images", { method: "POST", body: file }).then((r) => r.json()),
  remove: (id) => fetch(`/api/images/${id}`, { method: "DELETE" }).then(() => {}),
};

<EditorStoreProvider stores={{ documents, comments, images }}>
```

`quota` (`{ used, limit }`) is shown in the picker and stops uploads when reached. Leave
`remove` out for a read-only gallery — a host that caps uploads but cannot reclaim the
storage would otherwise be handing out a way round its own cap. Leave `upload` out, and set
`allowUrl: false`, for a gallery of your own images and nothing else.

Without a library the picker takes URLs only. The editor never inlines a file as base64:
most mail clients block `data:` images, and every agent turn would pay for the bytes.

## Your own sections

`EmailEditor` takes `blocks`: sections of your own, listed in the palette after the built-in
blocks, under `blockCategorySections`. Each is one `<mj-section>` of MJML; once dropped it is
ordinary MJML that the agent edits like any other section, and it gets its `sec-*` id then.

```tsx
const BLOCKS = [{ id: "footer", label: "Footer", mjml: FOOTER_MJML }] satisfies SectionBlock[];

<EmailEditor docId={docId} blocks={BLOCKS} /* … */ />;
```

The agent compiles the whole email strictly on every write, so a section the editor cannot
keep would block it in every email it is dropped in. `blockProblems(mjml)` says why a block
cannot be offered — it is not strict MJML, not exactly one section, carries a `sec-*`/`obj-*`
id, a link whose scheme is not http, https, mailto, tel or sms, or a `data:` image, holds markup
the editor drops, or uses a tag a section here cannot hold (`mj-table`, `mj-hero`, accordion
and carousel, which the editor cannot edit; `mj-wrapper` and `mj-raw`). The editor leaves such
a block out and logs why; call it in a test of your catalog to find out before your users do.
It needs a DOM, so run that test under jsdom. Labels are plain text. `blocks` is read once,
when the editor starts.

Every tile, built-in or yours, also works from the keyboard: Tab to it, and Enter or Space
adds it after the selected element or section (an element with nothing selected gets a
section of its own), selects it and announces it.

What an email loads from elsewhere: no built-in block carries a sample picture, but social
icons without a `src` of their own come from `www.mailjet.com`, and text without a
`font-family` gets MJML's default, Ubuntu from `fonts.googleapis.com`. Both reach every
reader's mail client, so name them wherever you list who receives your users' data.

## Copy

Every word the editor renders comes from a dictionary with English defaults, so a host
building in another language overrides rather than forks:

```tsx
<EditorStoreProvider
  stores={stores}
  labels={{
    appName: "Edytor MJML",
    send: "Wyślij",
    agentWorking: "Agent pracuje…",
    toolLabels: { set_section: "Podmieniam sekcję" },
  }}
>
```

Overrides are shallow-merged, so anything omitted stays English. The maps keyed by an id
are the exception and merge key by key, so translating one entry keeps the others:
`toolLabels` (by agent tool), `blockLabels` (by block id, e.g. `mj-2-columns`),
`elementNames` (by MJML tag), `deviceNames` (the preview sizes, by device id: `desktop`,
`mobile`) and `inspectorLabels` (the Settings tab's field and option names, and help as
`<key>.help`). `DEFAULT_LABELS` and the `EditorLabels` type are exported
if you want to see the full list or build a complete translation; for `inspectorLabels` the
keys in `DEFAULT_LABELS.inspectorLabels` are the whole set. Font and brand names (Arial,
Facebook) are shown as they are and have no key. A comment's element label (`Button: “Buy
now”`) is stored with the comment and read by the agent, so it uses the element's own name
and does not follow `elementNames`.

New keys arrive with new features, including in 0.1.x releases. They always have English
defaults, so a host passing `Partial<EditorLabels>` picks them up untouched; a host that
types a complete translation as `EditorLabels` fails to compile until it adds them, which is
the signal that there is a new string to translate.

Values that interpolate are functions rather than format strings — `copied(kind)`,
`completedSteps(count, failed)` — so word order belongs to the translator.

## Reaching the agent

`ChatPanel` posts to `/api/chat` on the same origin by default, which is what
`createChatHandler` from `@mjml-agent-editor/agent-node` mounts. Pass a `transport` to send
turns somewhere else — a different path, another service, or nowhere at all:

```tsx
import { DefaultChatTransport } from "ai";

const transport = useMemo(
  () => new DefaultChatTransport({ api: "https://agent.example.com/chat", body: { docId } }),
  [docId],
);

<ChatPanel docId={docId} transport={transport} {...handlers} />;
```

Any `ChatTransport<UIMessage>` works, so a transport that emits a recorded stream of
`UIMessageChunk`s drives the whole panel — streaming text, tool markers, section highlights
— without a single request. That is how the demo's scripted showcase runs with no agent
behind it.

Memoize it. A transport holding state restarts if it is rebuilt on every render.

## Showing what a tool made

The panel lists tool calls by name and collapses the finished ones. `renderToolResult` adds
something of the host's under that list, always visible, for each call that returned a result:

```tsx
<ChatPanel
  docId={docId}
  renderToolResult={(tool) =>
    tool.type === "tool-generate_chart" ? <Chart spec={tool.output} /> : null
  }
  {...handlers}
/>
```

`tool` is the AI SDK's `ToolUIPart`. Its `output` is `unknown`, so check its shape before using
it: the built-in tools report a failure as a result too, text starting with `ERROR:`, and a
stored conversation can hold output from an earlier version of a tool.

## Turns that outlive the panel

By default a turn lives as long as the request carrying it: unmount the panel and the
stream is cancelled, which also cancels the turn. A host can decide otherwise by draining
the agent's response itself and handing the browser a copy — then leaving a document stops
watching a turn instead of ending it.

`resume` is the other half of that. It asks the panel, on mount, to re-attach to a turn
already running for this document:

```tsx
<ChatPanel docId={docId} initialMessages={stored} resume={aTurnIsRunning} {...handlers} />
```

The request goes to `GET {api}/{docId}/stream`, so the host needs a route there that
answers with the turn so far — followed by the rest of it as it arrives — or **`204`** when
there is nothing running, which is the ordinary case and not an error.

Two things worth knowing when you build that route. The conversation a host stores through
`ChatSession` is written when a turn ends, so while one is in flight the history stops short
of the message that started it; keep that message somewhere and put it back into
`initialMessages`, or the reply arrives under no question. And a refusal answered as
`{"error": "..."}` — the shape the agent contract already uses — is shown to the visitor as
written, so a host's own sentence about limits or a document that is already busy reaches
them intact.

## When the host refuses

`onBeforeSend` flushes unsaved canvas changes before a turn, and **a rejection stops the
turn**, keeping the prompt in the box: the agent reads the stored document, so it would
otherwise answer about a version the visitor has moved past. The flush writes only when
the canvas differs from what the store last returned.

While a turn runs, from that flush until the document it left is loaded, the canvas is
read only, so the agent is the only writer. `ChatPanel` and `EmailEditor` coordinate this
through `EditorStoreProvider`; nothing needs wiring.

The visitor sees the host's own sentence when the rejection carries one:

| The rejection                            | Shown                       |
| ---------------------------------------- | --------------------------- |
| a `status` outside 400–499               | `labels.documentSaveFailed` |
| message is `{"error": "..."}`            | the `error` string          |
| a `status` of 400–499, any other message | the `message`, unless HTML  |
| no status and no recognizable body       | `labels.documentSaveFailed` |

So a `DocumentStore.save` refusing a document over a size cap should throw with
`status: 413` and a sentence. Autosave reports the same way, under one toast id.

## Switching the agent off

A host that stops the agent — a spending cap reached, a kill switch — passes
`agentUnavailable` and says why through the label of the same name:

```tsx
<EditorStoreProvider
  stores={stores}
  labels={{ ...translation, agentUnavailable: "The agent is paused for maintenance." }}
>
  <ChatPanel docId={docId} agentUnavailable={paused} {...handlers} />
</EditorStoreProvider>
```

The label only shows while the flag is set, so it can be passed all the time.

The message box, Send and "Apply changes from comments" are disabled, and the reason is
shown above them and linked to each through `aria-describedby`. The box shows no
placeholder meanwhile, so `chatPlaceholder` is not the place for the reason. Nothing else in
the panel can start a turn, including one the visitor sent just before the switch: a turn
whose pre-turn save is still running when the flag flips is dropped, and its prompt stays in
the box. That holds when the host sets the flag from inside `onBeforeSend`, for instance
because its save reported the cap. The conversation stays readable, and the canvas,
comments, preview, code, export and saving work as usual. Without the prop the panel
behaves as it always has.

The flag can flip while the page is open. The reason is announced through a live region,
and a keyboard user whose focus was on one of the controls being disabled is moved to it
rather than dropped to the page — and back to the message box when the agent returns.

It stops new turns only. A turn already running when the flag flips is left to finish and
Stop still ends it; `resume` still re-attaches to one. The server remains the place that
enforces the switch — the panel only stops offering what the server would refuse.

The empty-state copy (`chatEmptyTitle`, `chatEmptyDescription`) is left alone; override it
too if an empty conversation should mention the pause.

## A note on field names

The ports are camelCase (`sectionId`, `objectId`, `projectData`); Postgres columns are
snake_case. The mapping belongs in the adapter — see
`packages/store-supabase/src/index.ts` — and never leaks into the components.
