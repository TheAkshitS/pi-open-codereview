/** Turns `ocr`'s stderr progress stream into short, throttled status lines. */

/** ANSI escape sequences written by ocr's progress renderer. */
const ANSI_PATTERN =
  // oxlint-disable-next-line no-control-regex -- ANSI escapes are control characters.
  /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[@-Z\\-_]/gu;
/** Status text is rendered in a one-line footer, so it must stay short. */
const MAX_STATUS = 72;

/** How much of ocr's progress stream to surface. */
export type ProgressDetail = "off" | "phases" | "detail";

export const PROGRESS_DETAILS: readonly ProgressDetail[] = ["off", "phases", "detail"];

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "");
}

function clip(text: string): string {
  return text.length <= MAX_STATUS ? text : `${text.slice(0, MAX_STATUS - 1)}…`;
}

/** Group labels are comma-separated paths; one basename identifies the group. */
function shortenTarget(target: string): string {
  const first = target.split(",")[0]?.trim() ?? target;
  const base = first.split(/[\\/]/).pop() ?? first;
  return base.length > 0 ? base : first;
}

function groupTarget(body: string): string | undefined {
  const match = /for group "([^"]+)"/u.exec(body)?.[1];
  return match === undefined ? undefined : shortenTarget(match);
}

/**
 * Map one ocr stderr line to a status string, or undefined when the line stays out of the UI.
 *
 * Lines the reviewer writes about its own agent loop (`▶ code_search …`) are only
 * surfaced for `detail`; filtered-file notices are always noise.
 */
export function progressStatus(raw: string, detail: ProgressDetail): string | undefined {
  if (detail === "off") return undefined;
  const line = stripAnsi(raw).trim();
  if (!line.startsWith("[ocr]")) return undefined;
  const body = line.slice("[ocr]".length).trim();
  if (body.length === 0) return undefined;

  if (/^[▶✔✘]/u.test(body)) return detail === "detail" ? clip(body) : undefined;

  const changed = /^\d+ file\(s\) changed.*?reviewing (\d+)/u.exec(body)?.[1];
  if (changed !== undefined) return `reviewing ${changed} file(s)`;

  const round = /^(Round \d+\/\d+)/u.exec(body)?.[1];
  if (round !== undefined) {
    const target = groupTarget(body);
    return clip(target === undefined ? round : `${round} · ${target}`);
  }
  const planned = body.startsWith("Plan completed for group ");
  if (planned) {
    const target = groupTarget(body);
    return target === undefined ? "plan complete" : `planned ${target}`;
  }
  if (body.startsWith("Skipping plan phase for group ")) {
    const target = groupTarget(body);
    return target === undefined ? "reviewing group" : `reviewing ${target}`;
  }
  if (body.startsWith("Skipping ") || body.startsWith("Filtered ")) return undefined;
  return clip(body);
}

export interface ProgressSink {
  /** Feed one raw stderr line; lines are coalesced and throttled. */
  push(raw: string): void;
  /** Emit the most recent pending status right away. */
  flush(): void;
}

export interface ProgressSinkOptions {
  detail: ProgressDetail;
  /** Prefix for the emitted text, e.g. `"ocr review: "`. */
  prefix: string;
  /** Minimum gap between emitted updates. */
  intervalMs?: number;
  now?: () => number;
}

/**
 * Coalescing sink: ocr writes faster than a footer can usefully repaint, so only the
 * newest status is forwarded, at most once per `intervalMs`.
 */
export function createProgressSink(
  emit: (text: string) => void,
  options: ProgressSinkOptions,
): ProgressSink {
  const interval = options.intervalMs ?? 400;
  const now = options.now ?? (() => Date.now());
  // Any first status is due immediately, whatever clock the caller injected.
  let lastEmit = Number.NEGATIVE_INFINITY;
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (status: string): void => {
    pending = undefined;
    lastEmit = now();
    emit(`${options.prefix}${status}`);
  };

  const clear = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  return {
    push(raw) {
      const status = progressStatus(raw, options.detail);
      if (status === undefined) return;
      pending = status;
      const wait = interval - (now() - lastEmit);
      if (wait <= 0) {
        clear();
        send(status);
        return;
      }
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (pending !== undefined) send(pending);
      }, wait);
    },
    flush() {
      clear();
      if (pending !== undefined) send(pending);
    },
  };
}
