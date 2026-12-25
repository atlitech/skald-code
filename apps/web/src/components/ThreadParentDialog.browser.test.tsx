import type { AuthSessionState } from "@t3tools/contracts/auth";
import {
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ListThreadGroupingParentsResult,
} from "@t3tools/contracts/orchestrationV2";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RegistryContext } from "@effect/atom-react";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { environmentSession } from "../state/session";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { openThreadParentDialog, ThreadParentDialogHost } from "./ThreadParentDialog";

it("loads server parents, retries search and keeps a failed move open until retry succeeds", async () => {
  const threadRef = {
    environmentId: EnvironmentId.make("parent-picker"),
    threadId: ThreadId.make("child"),
  };
  const parentId = ThreadId.make("older-settled-parent");
  const target = { id: parentId, title: "Older release coordinator" };
  const shell = makeThreadFixture({
    environmentId: threadRef.environmentId,
    id: threadRef.threadId,
    title: "Connection tests",
  });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentThreadShells.threadShellAtom(threadRef), shell, {
        skipInitialRun: true,
      }),
    ],
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => registry.dispose());
  cleanup.defer(() => appAtomRegistry.reset());
  using _permission = vi
    .spyOn(threadEnvironment.setParent, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
    Atom.make(
      AsyncResult.success<AuthSessionState>({
        authenticated: true,
        scopes: ["orchestration:operate"],
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3_session",
        },
      }),
    ),
  );
  let answer: AsyncResult.AsyncResult<OrchestrationV2ListThreadGroupingParentsResult, Error> =
    AsyncResult.initial(true);
  const queryAtom = Atom.make(() => answer);
  const searchReply = Promise.withResolvers<OrchestrationV2ListThreadGroupingParentsResult>();
  const searchResult = Atom.make(Effect.promise(() => searchReply.promise));
  using query = vi
    .spyOn(orchestrationEnvironment, "listThreadGroupingParents")
    .mockImplementation(({ input }) => (input.query ? searchResult : queryAtom));
  const firstMove = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
  const retryMove = Deferred.makeUnsafe<{ sequence: number }>();
  using move = vi
    .spyOn(threadEnvironment.setParent, "run")
    .mockReturnValueOnce(Deferred.await(firstMove))
    .mockReturnValueOnce(Deferred.await(retryMove));
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadParentDialogHost />
    </RegistryContext.Provider>,
  );
  await act(() => openThreadParentDialog(threadRef));
  await expect.element(page.getByText("Finding threads…")).toBeVisible();
  await act(() => {
    answer = AsyncResult.fail(new Error("Connection interrupted"));
    registry.refresh(queryAtom);
  });
  await expect.element(page.getByRole("alert")).toHaveTextContent("Connection interrupted");
  answer = AsyncResult.success({ threads: [target], hasMore: true });
  await userEvent.click(page.getByRole("button", { name: "Retry", exact: true }));
  await expect.element(page.getByRole("button", { name: target.title })).toBeVisible();
  await expect
    .element(page.getByText("More threads are available. Refine your search."))
    .toBeVisible();
  await userEvent.fill(
    page.getByRole("textbox", { name: "Find a parent thread" }),
    "Older release",
  );
  await expect.element(page.getByText("Finding threads…")).toBeVisible();
  searchReply.resolve({ threads: [target], hasMore: false });
  const candidate = page.getByRole("button", { name: target.title });
  await expect.element(candidate).toBeVisible();
  expect(query).toHaveBeenLastCalledWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, query: "Older release" },
  });
  await userEvent.click(candidate);
  await expect.element(candidate).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await expect.element(page.getByRole("textbox", { name: "Find a parent thread" })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await act(() =>
    Deferred.doneUnsafe(
      firstMove,
      Effect.fail(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("move-parent"),
          commandType: "thread.metadata.update",
          message: "The parent was archived. Try again.",
        }),
      ),
    ),
  );
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The parent was archived. Try again.");
  await expect.element(candidate).toBeEnabled();
  await userEvent.click(candidate);
  await expect.element(candidate).toBeDisabled();
  await act(() => Deferred.doneUnsafe(retryMove, Effect.succeed({ sequence: 1 })));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(move).toHaveBeenCalledTimes(2);
  expect(move.mock.calls[1]?.[1]).toMatchObject({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, groupingParentThreadId: parentId },
  });
});
