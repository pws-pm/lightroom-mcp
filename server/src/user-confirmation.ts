import type { ClientCapabilities, ElicitRequestFormParams, ElicitResult } from "@modelcontextprotocol/server";
import { validateToolArgs } from "./validate-args.js";

// A slow answer is still an answer: the SDK's 60 s default would cancel a
// removal the person was about to approve.
const ANSWER_TIMEOUT_MS = 600_000;

type Question = (args: Record<string, unknown>) => { message: string; label: string };

// Tools whose effect cannot be taken back from Lightroom's History. `confirm:
// true` in their arguments is typed by the model, so a client that can show a
// form is asked for the person's own answer as well.
const QUESTIONS: Record<string, Question> = {
  remove_photos_from_catalog: (args) => {
    const ids = Array.isArray(args.photo_ids) ? args.photo_ids : [];
    const count = new Set(ids.map(String)).size;
    const photos = count === 1 ? "1 photo" : `${count} photos`;
    return {
      message: `Remove ${photos} from the Lightroom catalog? Catalog edits and metadata are lost. The files stay on disk.`,
      label: `Remove ${photos} from the catalog`,
    };
  },
};

export interface UserConfirmationDeps {
  capabilities: ClientCapabilities | undefined;
  ask: (params: ElicitRequestFormParams, options: { timeout: number; signal?: AbortSignal }) => Promise<ElicitResult>;
  signal?: AbortSignal;
}

// A bare `elicitation: {}` means form mode; a client that lists only `url`
// cannot show a form.
function canShowForm(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  if (!elicitation) return false;
  return "form" in elicitation || !("url" in elicitation);
}

/**
 * Asks the person to confirm a call that loses data. Returns null when the
 * call may run: the tool needs no confirmation, the client cannot show a form
 * (the model's `confirm: true` is then all there is, as before), the arguments
 * are invalid (the call fails on them without a question), or the person
 * agreed. Otherwise returns the reason the call must not run.
 */
export async function refusalWithoutUserConfirmation(
  name: string,
  args: unknown,
  deps: UserConfirmationDeps,
): Promise<string | null> {
  const question = Object.hasOwn(QUESTIONS, name) ? QUESTIONS[name] : undefined;
  if (!question || !canShowForm(deps.capabilities)) return null;
  if (typeof args !== "object" || args === null || validateToolArgs(name, args) !== null) return null;
  const { message, label } = question(args as Record<string, unknown>);
  let answer: ElicitResult;
  try {
    answer = await deps.ask({
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: label, default: false } },
        required: ["confirm"],
      },
    }, { timeout: ANSWER_TIMEOUT_MS, signal: deps.signal });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return `Nothing was changed: the confirmation request got no answer (${reason}).`;
  }
  if (answer.action === "accept" && answer.content?.confirm === true) return null;
  return "Nothing was changed: the user did not confirm this call. Do not retry it unless the user asks.";
}
