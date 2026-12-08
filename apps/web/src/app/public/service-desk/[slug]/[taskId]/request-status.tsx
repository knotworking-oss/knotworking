"use client";

import { createApiClient, unwrap, type ApiClient, type InferResponseType } from "@knotworking/api-client";
import { SERVICE_DESK_MAX_FILES, SERVICE_DESK_STATUS_PLACEHOLDER } from "@knotworking/core";
import { ReplyFiles, replyFormData } from "@/components/service-desk-files";
import { Badge } from "@knotworking/ui/components/badge";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from "react";

type Endpoint = ApiClient["v1"]["public"]["service-desk"][":slug"][":taskId"];
type View = InferResponseType<Endpoint["$get"], 200>;

const statusLabels: Record<View["status"], string> = {
  received: "Received",
  in_progress: "In progress",
  waiting: "Waiting for your reply",
  resolved: "Resolved",
  closed: "Closed",
};
const unavailable = "This link is unavailable. Use the link in the latest email about your request.";
const endpoint = (slug: string, taskId: string) =>
  createApiClient(`${window.location.origin}/api`).v1.public["service-desk"][":slug"][":taskId"];
// The token lives in the URL fragment, which browsers never send: it travels only in this header.
export const requestOptions = (token: string) => ({
  headers: { Authorization: `Bearer ${token}` },
  init: { credentials: "omit" as const, cache: "no-store" as const },
});
const when = (value: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

export function RequestStatus({ slug, taskId }: { slug: string; taskId: string }) {
  const [view, setView] = useState<View>();
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [composerVersion, setComposerVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  // Bumped on every credential change; results of requests from an earlier one are dropped.
  const generation = useRef(0);

  const load = useCallback(
    async (credential: string) => {
      const run = generation.current;
      try {
        const data = await unwrap(
          endpoint(slug, taskId).$get({ param: { slug, taskId } }, requestOptions(credential)),
        );
        if (run === generation.current) setView(data);
      } catch {
        if (run === generation.current) {
          setView(undefined);
          setMessage(unavailable);
        }
      }
    },
    [slug, taskId],
  );

  useEffect(() => {
    const read = () => {
      const credential = window.location.hash.slice(1);
      // A different link is a different credential: nothing typed under the old one carries over.
      generation.current++;
      setView(undefined);
      setToken(credential);
      setMessage("");
      setSent(false);
      setBody("");
      setFiles([]);
      setComposerVersion((version) => version + 1);
      setBusy(false);
      if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) {
        setMessage(unavailable);
        return;
      }
      void load(credential);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [load]);

  async function reply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!body.trim() && !files.length) || files.length > SERVICE_DESK_MAX_FILES) return;
    const website = String(new FormData(event.currentTarget).get("website") ?? "");
    const run = generation.current;
    const stale = () => run !== generation.current;
    setBusy(true);
    setMessage("");
    try {
      const api = endpoint(slug, taskId);
      const options = requestOptions(token);
      const res = files.length
        ? await fetch(api.replies["with-files"].$url({ param: { slug, taskId } }), {
            ...options.init,
            headers: options.headers,
            method: "POST",
            body: replyFormData({ body, website }, files),
          })
        : await api.replies.$post({ param: { slug, taskId }, json: { body, website } }, options);
      if (stale()) return;
      // The typed client only knows the success status.
      const status: number = res.status;
      if (status === 404) {
        setView(undefined);
        setMessage(unavailable);
        return;
      }
      if (status === 429) {
        setMessage("You've sent a lot of replies in the last hour. Try again later.");
        return;
      }
      if (status === 413) {
        setMessage("The attached files are too large. Try smaller files.");
        return;
      }
      if (!res.ok) throw new Error();
      setBody("");
      setFiles([]);
      setComposerVersion((version) => version + 1);
      setSent(true);
      await load(token);
    } catch {
      if (!stale()) setMessage("Your reply could not be sent. Try again.");
    } finally {
      if (!stale()) setBusy(false);
    }
  }

  async function download(file: { id: string; filename: string }) {
    const run = generation.current;
    try {
      const response = await endpoint(slug, taskId).attachments[":attachmentId"].$get(
        { param: { slug, taskId, attachmentId: file.id } },
        requestOptions(token),
      );
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (generation.current !== run) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      if (generation.current === run) setMessage("The attachment could not be downloaded.");
    }
  }

  if (!view) return <p role={message ? "alert" : "status"}>{message || "Loading your request…"}</p>;
  const open = view.status !== "resolved" && view.status !== "closed";
  return (
    <>
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">{view.workspaceName}</p>
        <h1 className="text-2xl font-semibold break-words">
          {view.reference && <span className="mr-2 text-muted-foreground">{view.reference}</span>}
          {view.title}
        </h1>
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Badge variant={open ? "secondary" : "outline"}>{statusLabels[view.status]}</Badge>
          Opened {when(view.openedAt)} · Updated {when(view.updatedAt)}
        </p>
      </div>
      {view.surveyLink && (
        <a className="inline-block text-sm underline" href={view.surveyLink}>
          Rate the support you received
        </a>
      )}
      <Card className="gap-4 p-5 sm:p-6">
        <h2 className="font-medium">Conversation</h2>
        {view.messages.length ? (
          <ol className="grid gap-3">
            {view.messages.map((m) => (
              <li
                key={m.id}
                className={m.direction === "inbound" ? "rounded-md bg-muted/50 p-3" : "rounded-md border p-3"}
              >
                <p className="mb-1 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {m.direction === "inbound" ? "You" : view.workspaceName}
                  </span>{" "}
                  · {when(m.createdAt)}
                </p>
                {m.body && (
                  <p className="text-sm break-words whitespace-pre-wrap">
                    {m.direction === "outbound"
                      ? m.body.split(SERVICE_DESK_STATUS_PLACEHOLDER).map((part, i) => (
                          <Fragment key={i}>
                            {i > 0 && (
                              <a className="underline" href={`#${token}`}>
                                View request status
                              </a>
                            )}
                            {part}
                          </Fragment>
                        ))
                      : m.body}
                  </p>
                )}
                {!!m.attachments.length && (
                  <ul className="mt-2 grid gap-1">
                    {m.attachments.map((file) => (
                      <li key={file.id}>
                        <button
                          type="button"
                          className="text-left text-sm break-all underline"
                          onClick={() => void download(file)}
                        >
                          {file.filename}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-muted-foreground">No replies yet.</p>
        )}
        <form className="grid gap-3 border-t pt-4" onSubmit={reply}>
          <label className="grid gap-1.5 text-sm font-medium">
            Add a reply
            <textarea
              className="min-h-24 rounded-md border bg-background px-3 py-2 text-sm font-normal"
              maxLength={10000}
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setSent(false);
              }}
            />
          </label>
          <ReplyFiles key={composerVersion} files={files} disabled={busy} onChange={setFiles} />
          <label className="absolute left-[-9999px]" aria-hidden>
            Leave this empty
            <input name="website" tabIndex={-1} autoComplete="off" />
          </label>
          {view.status === "resolved" && (
            <p className="text-sm text-muted-foreground">This request is resolved. Replying reopens it.</p>
          )}
          {view.status === "closed" && (
            <p className="text-sm text-muted-foreground">
              This request is closed. The team will still see your reply.
            </p>
          )}
          {message && (
            <p role="alert" className="text-sm text-destructive">
              {message}
            </p>
          )}
          {sent && <p role="status">Your reply was sent.</p>}
          <Button
            className="justify-self-start"
            type="submit"
            disabled={busy || (!body.trim() && !files.length) || files.length > SERVICE_DESK_MAX_FILES}
          >
            {busy ? "Sending…" : "Send reply"}
          </Button>
        </form>
      </Card>
    </>
  );
}
