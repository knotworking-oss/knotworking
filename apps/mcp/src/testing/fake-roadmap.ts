import { newId } from "@knotworking/core";
import type { Hono } from "hono";

export function mountFakeRoadmap(app: Hono, workspacePath: string) {
  const id = newId();
  app.get(`${workspacePath}/roadmap/initiatives`, (c) =>
    c.json({ initiatives: [{ id, name: "Website launch", parentId: null, projectIds: [] }] }),
  );
}
