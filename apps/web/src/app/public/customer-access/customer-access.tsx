"use client";

import { createApiClient, unwrap, type ApiClient, type InferResponseType } from "@knotworking/api-client";
import { formatMinutes, formatMoney } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Input } from "@knotworking/ui/components/input";
import { useEffect, useState, type FormEvent } from "react";

type Result = InferResponseType<ApiClient["v1"]["public"]["customer-links"]["view"]["$get"], 200>;
const customerApi = () => createApiClient(`${window.location.origin}/api`).v1.public["customer-links"];
const unavailable = "This link is unavailable. Ask the sender for a current link.";
const requestOptions = (token: string) => ({
  headers: { Authorization: `Bearer ${token}` },
  init: { credentials: "omit" as const, cache: "no-store" as const },
});

export function CustomerAccess() {
  const [result, setResult] = useState<Result>();
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let disposed = false;
    const load = () => {
      const credential = window.location.hash.slice(1);
      setResult(undefined);
      setToken(credential);
      setName("");
      setMessage("");
      if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) {
        setMessage(unavailable);
        return;
      }
      void unwrap(customerApi().view.$get({}, requestOptions(credential)))
        .then((data) => {
          if (!disposed && window.location.hash === `#${credential}`) setResult(data);
        })
        .catch(() => {
          if (!disposed && window.location.hash === `#${credential}`) setMessage(unavailable);
        });
    };
    load();
    window.addEventListener("hashchange", load);
    return () => {
      disposed = true;
      window.removeEventListener("hashchange", load);
    };
  }, []);

  const view = result?.view;

  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view?.kind !== "sales-quote" && view?.kind !== "service-quote") return;
    setBusy(true);
    setMessage("");
    try {
      const res = await customerApi().accept.$post(
        { json: { accept: true, name, revision: view.revision } },
        requestOptions(token),
      );
      if (window.location.hash !== `#${token}`) return;
      if (res.ok || res.status === 409) {
        setResult((data) => data && { ...data, accepted: true });
      } else if (res.status === 404) {
        setResult(undefined);
        setMessage(unavailable);
      } else {
        setMessage("Acceptance could not be confirmed. Check your name and try again.");
      }
    } catch {
      if (window.location.hash === `#${token}`) setMessage("Acceptance could not be confirmed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    if (view?.kind !== "invoice") return;
    setBusy(true);
    setMessage("");
    try {
      const response = await customerApi().pdf.$get({}, requestOptions(token));
      if (window.location.hash !== `#${token}`) return;
      if (response.status === 404) {
        setResult(undefined);
        setMessage(unavailable);
        return;
      }
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `${view.reference}.pdf`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (window.location.hash === `#${token}`) setMessage("The PDF could not be downloaded. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!view) return <p role="status">{message || "Loading customer link…"}</p>;
  return (
    <Card className="gap-4 p-5 sm:p-6">
      <div>
        <p className="text-sm text-muted-foreground">{view.customer}</p>
        <h2 className="text-xl font-semibold break-words">
          {view.kind === "invoice"
            ? "Invoice"
            : view.kind === "order-status"
              ? "Order"
              : view.kind === "service-status"
                ? "Service delivery"
                : "Quote"}{" "}
          {view.reference}
        </h2>
      </div>
      {view.kind === "invoice" && (
        <>
          <p>
            Issued {view.date}
            {view.dueDate && ` · Due ${view.dueDate}`}
          </p>
          <Button className="self-start" onClick={download} disabled={busy}>
            Download invoice PDF
          </Button>
        </>
      )}
      {view.kind === "order-status" && (
        <>
          <p>
            Order status <span className="capitalize">{view.status}</span>
          </p>
          {view.delivery && (
            <p>
              Delivery status <span className="capitalize">{view.delivery.status}</span>
              {view.delivery.hasReturns && " · Returns recorded"}
            </p>
          )}
        </>
      )}
      {(view.kind === "service-quote" || view.kind === "service-status") && (
        <>
          <h3 className="font-medium break-words">{view.title}</h3>
          {view.deliveryDate && <p>Target delivery date {view.deliveryDate}</p>}
          {view.kind === "service-status" && (
            <p>
              Delivery status <span className="capitalize">{view.status}</span>
            </p>
          )}
          {view.kind === "service-quote" && (
            <>
              <p className="break-words whitespace-pre-wrap">{view.scope}</p>
              {view.quotedMinutes !== null && (
                <p>
                  {formatMoney(view.unitPrice, view.currency, { maxDecimals: 8 })} per hour · Up to{" "}
                  {formatMinutes(view.quotedMinutes)}
                </p>
              )}
            </>
          )}
        </>
      )}
      {view.kind === "sales-quote" && (
        <>
          {view.validUntil && <p>Valid until {view.validUntil}</p>}
          <ul className="divide-y rounded-md border">
            {view.lines.map((line, index) => (
              <li key={index} className="space-y-1 p-3">
                <p className="font-medium break-words">{line.itemName}</p>
                <p className="text-sm">
                  {line.quantity} {line.unit} ×{" "}
                  {formatMoney(line.unitPrice, view.currency, { maxDecimals: 8 })} · Due {line.dueOn}
                </p>
                <p className="text-sm">
                  {line.value} {view.currency}
                </p>
              </li>
            ))}
          </ul>
          {view.terms && <p className="break-words whitespace-pre-wrap">{view.terms}</p>}
        </>
      )}
      {(view.kind === "sales-quote" || view.kind === "service-quote") && (
        <>
          <p className="font-medium">
            Total before tax {view.total} {view.currency}
          </p>
          <p className="text-sm text-muted-foreground">Revision {view.revision}</p>
          {result?.accepted ? (
            <p role="status">Acceptance recorded. The sender will review it and arrange the next steps.</p>
          ) : (
            <form key={token} className="grid gap-3 border-t pt-4" onSubmit={accept}>
              <label className="grid gap-1 text-sm">
                Your full name
                <Input
                  autoComplete="name"
                  maxLength={160}
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" required />
                {view.statement}
              </label>
              <Button className="justify-self-start" type="submit" disabled={busy || !name.trim()}>
                {busy ? "Recording acceptance…" : "Accept quote"}
              </Button>
            </form>
          )}
        </>
      )}
      {message && <p role="status">{message}</p>}
    </Card>
  );
}
