import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import unslopExtension from "../src/index.js";

/**
 * The extension is three lines, so these tests guard what those lines can
 * silently get wrong: forcing the whole prompt, which hides every section a
 * later extension adds, clobbering sections already there, and leaking Cursor
 * skill metadata into the prompt.
 */

type BeforeAgentStart = (
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
) => Promise<BeforeAgentStartEventResult | void> | BeforeAgentStartEventResult | void;

/** Only `on` is stubbed. It is the only method the entry point calls. */
function stubApi() {
  const handlers = new Map<string, BeforeAgentStart>();
  // SAFETY: safe cast — value is validated at boundary or test fixture with known shape.
  const rawPi: unknown = {
    on(event: string, handler: BeforeAgentStart): void {
      handlers.set(event, handler);
    },
  };
  const pi = rawPi as ExtensionAPI;
  return { pi, handlers };
}

function registeredHandler(): BeforeAgentStart {
  const { pi, handlers } = stubApi();
  unslopExtension(pi);
  const handler = handlers.get("before_agent_start");
  if (!handler) {
    throw new Error("no before_agent_start handler registered");
  }
  return handler;
}

/** One event per turn, as Pi builds it: every handler sees the same options object. */
function turnEvent(sections: Record<string, string> = {}): BeforeAgentStartEvent {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt: "",
    systemPrompt: "BASE",
    // SAFETY: safe cast — value is validated at boundary or test fixture with known shape.
    systemPromptOptions: { sections } as BeforeAgentStartEvent["systemPromptOptions"],
  };
}

// SAFETY: safe cast — value is validated at boundary or test fixture with known shape.
const ctx = {} as ExtensionContext;

async function inject(): Promise<string> {
  const event = turnEvent();
  await registeredHandler()(event, ctx);
  const injected = event.systemPromptOptions.sections.unslop;
  if (injected === undefined) {
    throw new Error("handler wrote no unslop section");
  }
  return injected;
}

describe("pi-unslop-rules injection", () => {
  it("subscribes to before_agent_start and nothing else", () => {
    // Every other turn-scoped hook loses the text to compaction or resume.
    const { pi, handlers } = stubApi();
    unslopExtension(pi);
    expect([...handlers.keys()]).toEqual(["before_agent_start"]);
  });

  it("returns no systemPrompt, which would stop Pi rendering every section", async () => {
    const result = await registeredHandler()(turnEvent(), ctx);
    expect(result?.systemPrompt).toBeUndefined();
  });

  it("leaves a later extension's section in the prompt", async () => {
    // Pi runs handlers in load order over one options object. Before this
    // fix, unslop's returned prompt froze it and `later` never reached the model.
    const event = turnEvent();
    const unslopResult = await registeredHandler()(event, ctx);
    const later: BeforeAgentStart = (e) => {
      e.systemPromptOptions.sections.later = "LATER RULES";
    };
    const laterResult = await later(event, ctx);
    expect(unslopResult?.systemPrompt).toBeUndefined();
    expect(laterResult?.systemPrompt).toBeUndefined();
    expect(Object.keys(event.systemPromptOptions.sections)).toEqual(["unslop", "later"]);
    expect(event.systemPromptOptions.sections.later).toBe("LATER RULES");
  });

  it("keeps sections an earlier extension already added", async () => {
    const event = turnEvent({ earlier: "EARLIER RULES" });
    await registeredHandler()(event, ctx);
    expect(event.systemPromptOptions.sections.earlier).toBe("EARLIER RULES");
    expect(event.systemPromptOptions.sections.unslop).toBeDefined();
  });

  it("carries the always-on preamble, which is the part upstream does not have", async () => {
    const injected = await inject();
    expect(injected).toContain("## Persistence");
    expect(injected).toContain("## Scope");
    expect(injected).toContain("Active every response.");
  });

  it("puts the scope guard before the rules it scopes", async () => {
    // A guard that arrives after 31 rewrite instructions has already lost.
    // Anchored to line starts: the provenance comment names "## Process" in
    // prose, and an unanchored search finds that instead of the heading.
    const heading = (text: string, name: string): number => text.indexOf(`\n${name}\n`);
    const injected = await inject();
    expect(heading(injected, "## Scope")).toBeGreaterThan(-1);
    expect(heading(injected, "## Scope")).toBeLessThan(heading(injected, "## Process"));
    expect(heading(injected, "## Process")).toBeLessThan(
      heading(injected, "## Patterns to detect and fix"),
    );
  });

  it("carries upstream's rules, first through last", async () => {
    const injected = await inject();
    expect(injected).toContain("1. **Puffery.**");
    expect(injected).toContain("31. **Prefer the plain word.**");
  });

  it("leaks no skill frontmatter", async () => {
    // The upstream file opens with Cursor skill metadata, including
    // `disable-model-invocation`. In a system prompt that is noise at best.
    const injected = await inject();
    expect(injected).not.toContain("disable-model-invocation");
    expect(injected).not.toContain("\nname: unslop");
  });

  it("states where the text came from", async () => {
    const injected = await inject();
    expect(injected).toContain("github.com/cursor/plugins");
    expect(injected).toContain("Lauren Tan");
  });

  it("writes the same text every turn instead of accumulating", async () => {
    const handler = registeredHandler();
    const event = turnEvent();
    await handler(event, ctx);
    const first = event.systemPromptOptions.sections.unslop;
    await handler(event, ctx);
    expect(event.systemPromptOptions.sections.unslop).toBe(first);
  });
});
