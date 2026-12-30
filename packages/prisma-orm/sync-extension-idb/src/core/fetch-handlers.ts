import { pullResponseSchema, pushResultSchema } from "../schemas";
import { ContractMismatchError } from "./contract-mismatch-error";
import { toMalformedWireEvent, toWireEvent, WireEncodeError } from "./wire-event";
import type { SyncWorkerOptions } from "./sync-worker";
import type { OutboxEvent, PushResult } from "../types";
import type { IdbContract } from "@prisma-idb/client-idb/orm";

/** HTTP transport configuration for a sync worker. Relative URLs require a browser location. */
export interface SyncFetchHandlersOptions {
  readonly pushUrl: string;
  readonly pullUrl: string;
  /** Custom transport, for example to attach a refreshed authorization token. */
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: HeadersInit;
  /** Defaults to fetch's same-origin credentials policy. */
  readonly credentials?: RequestCredentials;
}

/** Ready to spread into `createSyncWorker` or a managed sync client's worker options. */
export type SyncFetchHandlers = Pick<SyncWorkerOptions<IdbContract>, "pushHandler" | "pullHandler">;

/** Rejects mismatches before reading the body, including non-JSON 409 responses. */
async function readResponse(response: Response, operation: string): Promise<unknown> {
  if (response.status === 409) throw new ContractMismatchError();
  if (!response.ok) throw new Error(`${operation} failed: ${response.status}`);
  return response.json();
}

function serializeEvent(wireEvent: OutboxEvent, original: OutboxEvent): string {
  try {
    return JSON.stringify(wireEvent);
  } catch (error) {
    throw new WireEncodeError(original, error);
  }
}

/**
 * Creates fetch handlers that send the worker's client storage hash and surface
 * HTTP 409 as ContractMismatchError. The worker then emits `contractmismatch`
 * without advancing its cursor or consuming queued writes.
 */
export function createSyncFetchHandlers(options: SyncFetchHandlersOptions): SyncFetchHandlers {
  const fetchRequest = options.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async pushHandler(events, signal, context) {
      // An event that can't be encoded fails on its own, without a request, so the rest of the batch still syncs.
      const wireEvents: string[] = [];
      const unencodable: PushResult[] = [];
      const encodeErrors = new Map<string, { readonly error: string; readonly operation: string }>();
      for (const event of events) {
        try {
          // Serialize here too, so a value the encoder let through fails this event and not the whole call.
          wireEvents.push(serializeEvent(toWireEvent(context.contract, event), event));
        } catch (error) {
          if (!(error instanceof WireEncodeError)) throw error;
          if (event.groupId == null) {
            unencodable.push({ id: event.id, success: false, error: error.message, retryable: false });
            continue;
          }
          // The rest of its group must fail with it, so let the server reject the group and return the rows to restore.
          encodeErrors.set(event.id, { error: error.message, operation: event.operation });
          wireEvents.push(JSON.stringify(toMalformedWireEvent(context.contract, event)));
        }
      }
      if (events.length > 0 && wireEvents.length === 0) return unencodable;
      const headers = new Headers(options.headers);
      headers.set("content-type", "application/json");
      const head = JSON.stringify({ storageHash: context.storageHash, deviceId: context.deviceId });
      const response = await fetchRequest(options.pushUrl, {
        method: "POST",
        headers,
        credentials: options.credentials ?? "same-origin",
        redirect: "error",
        body: `${head.slice(0, -1)},"events":[${wireEvents.join(",")}]}`,
        signal,
      });
      const answers = pushResultSchema.array().parse(await readResponse(response, "Push"));
      const recordOfCreate = createRecords(events, answers, encodeErrors);
      const results = answers.map(({ id, success, error, retryable, version, record: sentRecord }) => {
        const encodeError = encodeErrors.get(id);
        const record = encodeError?.operation === "create" && !success ? recordOfCreate(id) : sentRecord;
        return {
          id,
          success,
          ...(error === undefined ? {} : { error: encodeError?.error ?? error }),
          ...(retryable === undefined ? {} : { retryable }),
          ...(record === undefined ? {} : { record }),
          ...(version === undefined ? {} : { version }),
        };
      });
      return [...unencodable, ...results];
    },
    async pullHandler(fromChangelogId, signal, context) {
      const url = new URL(options.pullUrl, globalThis.location?.href);
      // Replace any stale cursor in the endpoint URL; retain its other parameters.
      if (fromChangelogId) url.searchParams.set("since", fromChangelogId);
      else url.searchParams.delete("since");
      url.searchParams.set("storageHash", context.storageHash);
      const response = await fetchRequest(url.href, {
        headers: new Headers(options.headers),
        credentials: options.credentials ?? "same-origin",
        redirect: "error",
        signal,
      });
      return pullResponseSchema.parse(await readResponse(response, "Pull"));
    },
  };
}

/**
 * Finds the server's row for a rejected create that went out without its key, so the server could not
 * look it up. The latest earlier event of the same row in the batch says what the server has: a rejected
 * event carries the row, and an applied delete removed it. Without such an event the server has no row.
 * `undefined` leaves the local row for the next pull.
 */
function createRecords(
  events: readonly OutboxEvent[],
  answers: readonly {
    readonly id: string;
    readonly success: boolean;
    readonly record?: PushResult["record"] | undefined;
  }[],
  encodeErrors: ReadonlyMap<string, { readonly operation: string }>
): (id: string) => PushResult["record"] {
  const answerOf = new Map(answers.map((answer) => [answer.id, answer]));
  return (id) => {
    const index = events.findIndex((event) => event.id === id);
    const rowId = events[index]?.versionMetaId;
    if (rowId == null) return undefined;
    for (const event of events.slice(0, index).reverse()) {
      const answer = answerOf.get(event.id);
      // An event that was never sent changed nothing, and neither did an earlier create without its key.
      if (event.versionMetaId !== rowId || !answer) continue;
      if (answer.success) return event.operation === "delete" ? null : undefined;
      if (encodeErrors.get(event.id)?.operation !== "create") return answer.record;
    }
    return null;
  };
}
