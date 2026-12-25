import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { AgentToolsMcpServer } from "@t3tools/contracts/agentTools";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type SignInState =
  | { readonly phase: "starting"; readonly server: string }
  | {
      readonly phase: "ready" | "finishing";
      readonly server: string;
      readonly url: string;
      readonly autoCallback: boolean;
    }
  | {
      readonly phase: "failed";
      readonly server: string;
      readonly url: string | null;
      readonly autoCallback: boolean;
      readonly message: string;
    };

function McpServerStatusBadge({ server }: { readonly server: AgentToolsMcpServer }) {
  if (server.authStatus === "signed-in") {
    return (
      <Badge variant="success">
        <T>Signed in</T>
      </Badge>
    );
  }
  if (server.authStatus === "needs-auth") {
    return (
      <Badge variant="warning">
        <T>Sign-in required</T>
      </Badge>
    );
  }
  return (
    <Badge variant="outline">
      <T>Not signed in</T>
    </Badge>
  );
}

/**
 * Lets users sign in to or sign out of OAuth-managed HTTP MCP servers once per environment so
 * every provider (including Antigravity, Claude Code, and Codex) shares the same credential.
 */
export function McpServersAuthSettings({
  environmentId,
  projectId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const allowed = useAtomValue(serverEnvironment.mcpServerAuthStart.permissionAtom(environmentId));
  const toolsResult = useAtomValue(
    serverEnvironment.toolsList({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
  );
  const start = useAtomCommand(serverEnvironment.mcpServerAuthStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpServerAuthComplete, {
    reportFailure: false,
  });
  const wait = useAtomCommand(serverEnvironment.mcpServerAuthWait, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpServerAuthSignOut, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignInState | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [signingOutServer, setSigningOutServer] = useState<string | null>(null);
  const attempt = useRef(0);

  if (toolsResult._tag !== "Success") return null;
  const oauthServers = toolsResult.value.mcpServers.filter(
    (server) => server.authSupported === true,
  );
  if (oauthServers.length === 0) return null;

  const canManage = !readOnly && allowed;
  const close = () => {
    attempt.current += 1;
    setSignIn(null);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async (server: string, force = false) => {
    const current = ++attempt.current;
    setSignIn({ phase: "starting", server });
    setCallbackUrl("");
    const callbackOrigin = readPreparedConnection(environmentId)?.httpBaseUrl ?? undefined;
    const targetInput = {
      server,
      ...(projectId === undefined ? {} : { projectId }),
    };
    const result = await start({
      environmentId,
      input: {
        ...targetInput,
        ...(callbackOrigin === undefined ? {} : { callbackOrigin }),
        ...(force ? { force: true } : {}),
      },
    });
    if (current !== attempt.current) return;
    if (result._tag === "Failure") {
      setSignIn({
        phase: "failed",
        server,
        url: null,
        autoCallback: false,
        message: formatEnvironmentQueryError(result.cause, m),
      });
    } else if (result.value.authorizationUrl === null) {
      done(server);
    } else {
      const autoCallback = result.value.autoCallback === true;
      setSignIn({ phase: "ready", server, url: result.value.authorizationUrl, autoCallback });
      if (result.value.flowId) {
        const flowId = result.value.flowId;
        void wait({ environmentId, input: { ...targetInput, flowId } }).then((waited) => {
          if (current !== attempt.current) return;
          if (waited._tag === "Success") {
            done(server);
          }
        });
      }
    }
  };
  const finish = async (server: string, url: string, autoCallback: boolean) => {
    if (callbackUrl.trim().length === 0) return;
    const current = ++attempt.current;
    setSignIn({ phase: "finishing", server, url, autoCallback });
    const result = await complete({
      environmentId,
      input: {
        server,
        ...(projectId === undefined ? {} : { projectId }),
        callbackUrl: callbackUrl.trim(),
      },
    });
    if (current !== attempt.current) return;
    if (result._tag === "Failure") {
      setSignIn({
        phase: "failed",
        server,
        url,
        autoCallback,
        message: formatEnvironmentQueryError(result.cause, m),
      });
    } else {
      done(server);
    }
  };
  const handleSignOut = async (server: string) => {
    setSigningOutServer(server);
    const result = await signOut({
      environmentId,
      input: { server, ...(projectId === undefined ? {} : { projectId }) },
    });
    setSigningOutServer(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't sign out of ${{ server }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    } else {
      toastManager.add({ type: "success", title: gt`Signed out of ${{ server }}` });
    }
  };

  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;
  const autoCallback = signIn !== null && signIn.phase !== "starting" ? signIn.autoCallback : false;

  return (
    <SettingsSection title={gt`MCP server sign-ins`}>
      {oauthServers.map((server) => (
        <SettingsRow
          key={server.name}
          title={
            <span className="inline-flex items-center gap-2">
              <span>{server.name}</span>
              <McpServerStatusBadge server={server} />
            </span>
          }
          description={server.summary}
          control={
            canManage ? (
              <div className="flex items-center gap-2">
                {server.authStatus === "signed-in" ? (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={signingOutServer === server.name}
                      onClick={() => void begin(server.name, true)}
                    >
                      <T>Reconnect</T>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={signingOutServer === server.name}
                      onClick={() => void handleSignOut(server.name)}
                    >
                      <T>Sign out</T>
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void begin(server.name, false)}
                  >
                    <T>Sign in</T>
                  </Button>
                )}
              </div>
            ) : null
          }
        />
      ))}
      <Dialog
        open={signIn !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{gt`Sign in to ${{ server: signIn?.server ?? "" }}`}</DialogTitle>
            <DialogDescription>
              {autoCallback ? (
                <T>
                  Approve access in your browser to finish automatically. If your browser can't
                  reach this server, copy the address it lands on and paste it below.
                </T>
              ) : (
                <T>
                  Approve access in your browser. It then opens a page that may not load: copy that
                  page's address and paste it here.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {signIn?.phase === "starting" ? (
              <p className="text-sm text-muted-foreground">
                <T>Starting the sign-in…</T>
              </p>
            ) : null}
            {signIn !== null && url !== null ? (
              <form
                id={formId}
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void finish(signIn.server, url, autoCallback);
                }}
              >
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void ensureLocalApi().shell.openExternal(url)}
                  >
                    <ExternalLinkIcon aria-hidden />
                    <T>Open sign-in page</T>
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                    {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                    <T>Copy link</T>
                  </Button>
                </div>
                <label className="grid gap-1.5 text-sm">
                  <T>Address of the page your browser opened</T>
                  <Input
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={callbackUrl}
                    maxLength={16_384}
                    disabled={signIn.phase === "finishing"}
                    onChange={(event) => setCallbackUrl(event.target.value)}
                  />
                </label>
              </form>
            ) : null}
            {signIn?.phase === "failed" ? (
              <p role="alert" className="mt-3 text-sm text-destructive-foreground">
                {signIn.message}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            {signIn !== null && url === null && signIn.phase === "failed" ? (
              <Button onClick={() => void begin(signIn.server, true)}>
                <T>Try again</T>
              </Button>
            ) : (
              <Button
                type="submit"
                form={formId}
                disabled={
                  url === null || signIn?.phase === "finishing" || callbackUrl.trim().length === 0
                }
              >
                <T>Finish sign-in</T>
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
