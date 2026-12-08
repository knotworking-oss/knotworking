"use client";

import { createApiClient, unwrap } from "@knotworking/api-client";
import { serviceDeskRatings, type ServiceDeskRating } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { useEffect, useRef, useState } from "react";
import { requestOptions } from "../request-status";

const endpoint = () =>
  createApiClient(`${window.location.origin}/api`).v1.public["service-desk"][":slug"][":taskId"].survey;

export function RequestSurvey({ slug, taskId }: { slug: string; taskId: string }) {
  const [token, setToken] = useState("");
  const [survey, setSurvey] = useState<{
    workspaceName: string;
    title: string;
    reference: string | null;
    answered: boolean;
  }>();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  useEffect(() => {
    async function load() {
      const credential = window.location.hash.slice(1);
      const run = ++generation.current;
      setToken(credential);
      setSurvey(undefined);
      setComment("");
      setBusy(false);
      setError("");
      try {
        if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new Error();
        const result = await unwrap(endpoint().$get({ param: { slug, taskId } }, requestOptions(credential)));
        if (run === generation.current) setSurvey(result);
      } catch {
        if (run === generation.current) setError("This survey link is unavailable.");
      }
    }
    void load();
    window.addEventListener("hashchange", load);
    return () => {
      generation.current++;
      window.removeEventListener("hashchange", load);
    };
  }, [slug, taskId]);

  async function rate(rating: ServiceDeskRating) {
    const run = generation.current;
    setBusy(true);
    setError("");
    try {
      await unwrap(
        endpoint().$post({ param: { slug, taskId }, json: { rating, comment } }, requestOptions(token)),
      );
      if (run === generation.current) setSurvey((current) => current && { ...current, answered: true });
    } catch {
      if (run === generation.current) setError("Your rating could not be sent.");
    } finally {
      if (run === generation.current) setBusy(false);
    }
  }

  if (!survey) return <p role={error ? "alert" : "status"}>{error || "Loading survey…"}</p>;
  return (
    <Card className="gap-4 p-5 sm:p-6">
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">{survey.workspaceName}</p>
        <h1 className="text-2xl font-semibold">How was the support you received?</h1>
        <p className="text-sm break-words">{[survey.reference, survey.title].filter(Boolean).join(" · ")}</p>
      </div>
      {survey.answered ? (
        <p role="status">Thank you. Your rating was recorded.</p>
      ) : (
        <div className="grid gap-3">
          <label className="grid gap-1 text-sm">
            Comment (optional)
            <textarea
              className="min-h-20 rounded-md border bg-background px-3 py-2"
              maxLength={2000}
              value={comment}
              disabled={busy}
              onChange={(event) => setComment(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Your rating">
            {serviceDeskRatings.map((rating) => (
              <Button
                key={rating}
                type="button"
                variant="outline"
                className="capitalize"
                disabled={busy}
                onClick={() => void rate(rating)}
              >
                {rating}
              </Button>
            ))}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
