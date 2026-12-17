import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  threadIssueKeysEqual,
  type EnvironmentId,
  type IssueListEntry,
  type IssueListInput,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ListFilterIcon, LoaderIcon } from "lucide-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { newMessageId, newThreadId } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { issueEnvironment, useIssueList } from "~/state/issues";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "~/types";

import { issueTrackerPresentation } from "../issue/issuePresentation";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Live refresh is cheap here: one small listing of the viewer's own open issues. */
const TODOS_REFRESH_MS = 30_000;
const TODOS_LIMIT = 50;

const TODOS_INPUT: IssueListInput = {
  state: "open",
  involvement: "assigned",
  limit: TODOS_LIMIT,
  sort: "updated",
};

/** Statuses the viewer turned off, kept across restarts. New statuses show until turned off. */
const HIDDEN_STATES_KEY = "t3code:linear-todos:hidden-states";

function readHiddenStates(): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(HIDDEN_STATES_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((value) => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function writeHiddenStates(states: ReadonlyArray<string>) {
  try {
    window.localStorage.setItem(HIDDEN_STATES_KEY, JSON.stringify(states));
  } catch {
    // Storage can be full or forbidden; the filter then lasts until reload.
  }
}

/** What a linked thread is doing, for the row's progress line. */
function threadProgress(shell: EnvironmentThreadShell): "working" | "settled" | "idle" {
  if (isThreadWorking(shell)) return "working";
  const settled =
    shell.settledOverride === "settled" ||
    (shell.settledAt !== null && shell.settledOverride !== "active");
  return settled ? "settled" : "idle";
}

function issueKey(entry: IssueListEntry) {
  return { tracker: entry.tracker, host: entry.host, scope: entry.scope, key: entry.key };
}

function issuePrompt(entry: IssueListEntry, body: string | null) {
  const description = body?.trim();
  return [
    `Work on Linear issue ${entry.displayKey}: ${entry.title}`,
    entry.url,
    ...(description ? ["", description] : []),
  ].join("\n");
}

/**
 * The viewer's open Linear issues as a square card under the thread details card. A click starts
 * a thread for the issue in the project bound to its team, or opens the one already linked to it.
 */
export function LinearTodosCard({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const navigate = useNavigate();
  const list = useIssueList([{ environmentId, input: TODOS_INPUT }]);
  useLiveRefresh(
    () => {
      if (list.isPending) return false;
      list.reload();
    },
    { key: `linear-todos:${environmentId}`, intervalMs: TODOS_REFRESH_MS },
  );
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const shells = useVisibleThreadShells();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const linkIssue = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  const readDetail = useAtomQueryRunner(issueEnvironment.detail, { reportFailure: false });
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [hiddenStates, setHiddenStates] = useState(readHiddenStates);
  const toggleState = (state: string, visible: boolean) => {
    const next = visible
      ? hiddenStates.filter((value) => value !== state)
      : [...hiddenStates, state];
    setHiddenStates(next);
    writeHiddenStates(next);
  };

  const allEntries = list.answers
    .flatMap(([answerEnvironmentId, answer]) =>
      answerEnvironmentId === environmentId ? answer.entries : [],
    )
    .filter((entry) => entry.tracker === "linear");
  // Hidden statuses stay in the menu even with no issues, so they can be turned back on.
  const stateNames = [
    ...new Set([...allEntries.map((entry) => entry.state.name), ...hiddenStates]),
  ];
  const entries = allEntries.filter((entry) => !hiddenStates.includes(entry.state.name));
  const linkedThreadFor = (entry: IssueListEntry) =>
    shells.find(
      (shell) =>
        shell.environmentId === environmentId &&
        (shell.issues ?? []).some((link) => threadIssueKeysEqual(link, issueKey(entry))),
    ) ?? null;

  const openThread = (threadId: ReturnType<typeof newThreadId>) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });

  const start = async (entry: IssueListEntry) => {
    const rowKey = `${entry.scope}/${entry.key}`;
    if (startingKey !== null) return;
    const existing = linkedThreadFor(entry);
    if (existing) {
      void openThread(existing.id);
      return;
    }
    const resolved = resolveProjectSettings(settings, entry.projectId).settings;
    const { selection } = resolveNewThreadModelSelection({
      defaultSelection:
        resolved.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers, settings, entry.projectId),
      fallbackSelection: settings.fallbackModelSelection,
      providers,
      settings,
      projectId: entry.projectId,
      now: Date.now(),
    });
    if (!selection) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not start a thread")),
        description: m(msg("No model is available for this project. Pick one in Settings.")),
      });
      return;
    }
    setStartingKey(rowKey);
    try {
      const detail = await readDetail({
        environmentId,
        input: { projectId: entry.projectId, ...issueKey(entry) },
      });
      const body = detail._tag === "Success" ? detail.value.body : null;
      const threadId = newThreadId();
      const title = `${entry.displayKey} ${entry.title}`;
      const result = await startTurn({
        environmentId,
        input: {
          threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: issuePrompt(entry, body),
            attachments: [],
          },
          modelSelection: selection,
          runtimeMode: resolved.defaultRuntimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          bootstrap: {
            createThread: {
              projectId: entry.projectId,
              title,
              modelSelection: selection,
              runtimeMode: resolved.defaultRuntimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
            },
          },
        },
      });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: m(msg("Could not start a thread")),
          description: entry.displayKey,
        });
        return;
      }
      // The link is what turns this row into "open thread" next time; a failure leaves a plain thread.
      await linkIssue({
        environmentId,
        input: {
          threadId,
          ...issueKey(entry),
          projectId: entry.projectId,
          url: entry.url,
          displayKey: entry.displayKey,
          title: entry.title,
          source: "manual",
        },
      });
      void openThread(threadId);
    } finally {
      setStartingKey(null);
    }
  };

  const LinearIcon = issueTrackerPresentation("linear").Icon;
  return (
    <div
      className="dropdown-glass isolate flex aspect-square w-full shrink-0 flex-col overflow-hidden rounded-2xl"
      data-linear-todos-card
    >
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium text-muted-foreground">
        <LinearIcon className="size-3.5" aria-hidden />
        <span className="flex-1">
          <T>My Linear todos</T>
        </span>
        {list.isPending ? <LoaderIcon className="size-3 animate-spin" aria-hidden /> : null}
        <span className="tabular-nums">{entries.length}</span>
        <Menu>
          <MenuTrigger
            aria-label={m(msg("Filter by status"))}
            render={
              <Button variant={hiddenStates.length > 0 ? "secondary" : "ghost"} size="icon-xs" />
            }
          >
            <ListFilterIcon className="size-3.5" aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Show statuses</T>
              </MenuGroupLabel>
              {stateNames.map((state) => (
                <MenuCheckboxItem
                  key={state}
                  indicatorPlacement="end"
                  checked={!hiddenStates.includes(state)}
                  onCheckedChange={(checked) => toggleState(state, Boolean(checked))}
                >
                  {state}
                </MenuCheckboxItem>
              ))}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {entries.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4 text-center text-xs text-muted-foreground">
            {list.isPending ? (
              <T>Loading…</T>
            ) : list.error ? (
              list.error
            ) : allEntries.length > 0 ? (
              <T>Every status is filtered out. Use the filter to show some.</T>
            ) : (
              <T>
                No open Linear issues assigned to you. Connect Linear and bind a team to a project
                in Settings → Source control.
              </T>
            )}
          </div>
        ) : (
          entries.map((entry) => {
            const rowKey = `${entry.scope}/${entry.key}`;
            const thread = linkedThreadFor(entry);
            const linked = thread !== null;
            const progress = thread ? threadProgress(thread) : null;
            return (
              <button
                key={`${entry.projectId}:${rowKey}`}
                type="button"
                aria-label={linked ? m(msg("Open the linked thread")) : m(msg("Start a thread"))}
                disabled={startingKey !== null}
                onClick={() => void start(entry)}
                className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-60"
              >
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2">{entry.title}</span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    <span
                      className={
                        /progress|started|doing/i.test(entry.state.name)
                          ? "text-warning"
                          : undefined
                      }
                    >
                      {entry.state.name}
                    </span>
                    {progress ? " · " : ""}
                    {progress === "working" ? (
                      <span className="text-foreground">
                        <LoaderIcon className="mr-1 inline size-2.5 animate-spin" aria-hidden />
                        <T>Working</T>
                      </span>
                    ) : progress === "settled" ? (
                      <T>Settled</T>
                    ) : progress === "idle" ? (
                      <T>Thread</T>
                    ) : null}
                  </span>
                </span>
                {startingKey === rowKey ? (
                  <LoaderIcon className="mt-1 size-3 shrink-0 animate-spin" aria-hidden />
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
