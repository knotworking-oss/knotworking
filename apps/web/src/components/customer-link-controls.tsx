"use client";

import { type ApiClient, type InferResponseType } from "@knotworking/api-client";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Input } from "@knotworking/ui/components/input";
import { useEffect, useState } from "react";
import { browserApi, errorMessage, unwrap, unwrapEmpty } from "@/lib/auth-client";

type Endpoint = ApiClient["v1"]["workspaces"][":slug"]["customer-links"][":kind"][":recordId"];
type LinkList = InferResponseType<Endpoint["$get"], 200>;
type Kind = "service-quote" | "sales-quote" | "invoice" | "order-status" | "service-status";
const labels: Record<Kind, string> = {
  "service-quote": "Customer quote links",
  "sales-quote": "Customer quote links",
  invoice: "Customer invoice links",
  "order-status": "Customer order status links",
  "service-status": "Customer delivery status links",
};

export function CustomerLinkControls({
  slug,
  recordId,
  revision,
  kind,
  canIssue,
}: {
  slug: string;
  recordId: string;
  revision: number;
  kind: Kind;
  canIssue: boolean;
}) {
  const [data, setData] = useState<LinkList>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState(7);
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const endpoint = () => browserApi().v1.workspaces[":slug"]["customer-links"][":kind"][":recordId"];
  const param = { slug, kind, recordId };

  useEffect(() => {
    let current = true;
    void unwrap(endpoint().$get({ param: { slug, recordId, kind }, query: { page: String(page) } }))
      .then((result) => {
        if (current) setData(result);
      })
      .catch((err: unknown) => {
        if (current) setError(errorMessage(err));
      });
    return () => {
      current = false;
    };
  }, [slug, recordId, kind, revision, page, refresh]);

  async function issue() {
    setBusy(true);
    setError("");
    setUrl("");
    setCopied(false);
    try {
      const result = await unwrap(
        endpoint().$post({ param, json: { expectedRevision: revision, expiresInHours: days * 24 } }),
      );
      setUrl(result.url);
      setPage(0);
      setRefresh((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(linkId: string) {
    setBusy(true);
    setError("");
    try {
      await unwrapEmpty(endpoint()[":linkId"].$delete({ param: { ...param, linkId } }));
      setUrl("");
      setRefresh((n) => n + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!canIssue && data && !data.links.length && !data.acceptances.length) return null;
  return (
    <Card className="gap-3 p-4 text-sm print:hidden">
      <h2 className="font-medium">{labels[kind]}</h2>
      {data?.acceptances.map((entry) => (
        <details key={entry.id} className="rounded-md border p-3">
          <summary className="cursor-pointer break-words">
            Revision {entry.revision} accepted by {entry.acceptedByName} ·{" "}
            {new Date(entry.acceptedAt!).toLocaleString()}
          </summary>
          <p className="mt-2">
            The recipient entered this name using the customer link. Review the evidence before proceeding
            with the staff handoff.
          </p>
          <pre className="mt-2 overflow-auto text-xs break-words whitespace-pre-wrap">
            {JSON.stringify(entry.evidence, null, 2)}
          </pre>
        </details>
      ))}
      {canIssue && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void issue();
          }}
        >
          <label className="grid gap-1">
            Expires in days
            <Input
              type="number"
              className="w-28"
              min={1}
              max={30}
              required
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
            />
          </label>
          <Button variant="outline" type="submit" disabled={busy}>
            Create link
          </Button>
        </form>
      )}
      {url && (
        <div className="space-y-2">
          <p>
            Copy this link now and share it with the intended recipient. Anyone with the link can use it until
            it expires or is revoked.
          </p>
          <div className="flex gap-2">
            <Input
              aria-label="Customer link"
              readOnly
              value={url}
              onFocus={(event) => event.target.select()}
            />
            <Button
              variant="outline"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(url)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false));
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      )}
      {data && data.links.length > 0 && (
        <ul className="divide-y">
          {data.links.map((link) => (
            <li key={link.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <span>
                Created {new Date(link.createdAt).toLocaleString()} · Expires{" "}
                {new Date(link.expiresAt).toLocaleString()}
                {link.revokedAt && " · Revoked"}
              </span>
              {!link.revokedAt && (
                <Button size="sm" variant="outline" onClick={() => revoke(link.id)} disabled={busy}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(page > 0 || data?.hasMore) && (
        <nav aria-label="Customer links" className="flex gap-2">
          <Button size="sm" variant="outline" disabled={!page} onClick={() => setPage((n) => n - 1)}>
            Newer
          </Button>
          <Button size="sm" variant="outline" disabled={!data?.hasMore} onClick={() => setPage((n) => n + 1)}>
            Older
          </Button>
        </nav>
      )}
      {error && <p role="alert">{error}</p>}
    </Card>
  );
}
