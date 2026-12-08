import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

const modules = ["tasks", "intake", "service_desk"] as const;

describe("Service desk tools", () => {
  it("reads queues and tickets through the catalogue", async () => {
    const { call, fake, close } = await connect({ modules, listMode: "catalogue" });
    try {
      expect((await call("list_service_desk_queues", { workspace: "acme" })).data.queues).toHaveLength(1);
      const open = await call("list_service_desk_tickets", { workspace: "acme" });
      expect(open.data.items[0]).toMatchObject({ taskId: fake.serviceDesk.taskId, reference: "SUP-1" });
      expect(
        (await call("list_service_desk_tickets", { workspace: "acme", status: "resolved" })).data.items,
      ).toEqual([]);
      expect(
        (await call("list_service_desk_tickets", { workspace: "acme", status: "breached" })).data.items,
      ).toEqual([]);
      const other = "00000000-0000-4000-8000-000000000001";
      expect(
        (await call("list_service_desk_tickets", { workspace: "acme", queue_id: other, before: other })).data
          .items,
      ).toEqual([]);
      expect(fake.serviceDesk.listQueries.at(-1)).toEqual({ queueId: other, before: other });
      const detail = await call("get_service_desk_ticket", {
        workspace: "acme",
        task_id: fake.serviceDesk.taskId,
      });
      expect(detail.data.ticket.requesterEmail).toBe("sam@example.com");
    } finally {
      await close();
    }
  });

  it("applies a saved reply as a draft without posting a message", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { queue, canned, taskId } = fake.serviceDesk;
      const listed = await call("list_service_desk_canned_replies", {
        workspace: "acme",
        queue_id: queue.id,
      });
      expect(listed.data.replies).toEqual([canned]);
      const draft = await call("apply_service_desk_canned_reply", {
        workspace: "acme",
        task_id: taskId,
        canned_reply_id: canned.id,
      });
      expect(draft.data.body).toBe("Hi Sam, we are looking into SUP-1. {{status_link}}");
      expect(fake.serviceDesk.messages).toEqual([]);
    } finally {
      await close();
    }
  });

  it("offers replies only with the API access switch, and passes the expected requester", async () => {
    const hidden = await connect({ modules });
    try {
      const names = (await hidden.client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("get_service_desk_ticket");
      expect(names).not.toContain("reply_to_service_desk_ticket");
      expect(names).not.toContain("set_service_desk_ticket_waiting");
    } finally {
      await hidden.close();
    }

    const { call, client, fake, close } = await connect({ modules, enable: ["service_desk.reply"] });
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "reply_to_service_desk_ticket");
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
      const taskId = fake.serviceDesk.taskId;
      const stale = await call("reply_to_service_desk_ticket", {
        workspace: "acme",
        task_id: taskId,
        body: "Fixed now",
        expected_requester_email: "someone@else.test",
      });
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale)).toContain("requester_changed");
      const sent = await call("reply_to_service_desk_ticket", {
        workspace: "acme",
        task_id: taskId,
        body: "Fixed now",
        expected_requester_email: "sam@example.com",
      });
      expect(sent.isError).toBe(false);
      expect(sent.data.emailState).toBe("pending");
      expect(fake.serviceDesk.messages.map((m) => m.body)).toEqual(["Fixed now"]);

      const blank = await call("reply_to_service_desk_ticket", {
        workspace: "acme",
        task_id: taskId,
        body: "   ",
        expected_requester_email: "sam@example.com",
      });
      expect(blank.isError).toBe(true);

      // No requester email: the reply only shows on the status page.
      fake.serviceDesk.ticket.requesterEmail = null;
      const pageOnly = await call("reply_to_service_desk_ticket", {
        workspace: "acme",
        task_id: taskId,
        body: "Posted on the page",
        expected_requester_email: null,
      });
      expect(pageOnly.data.emailState).toBe("none");

      // Asking the requester something can pause the resolution clock, and resuming is a tool too.
      const asked = await call("reply_to_service_desk_ticket", {
        workspace: "acme",
        task_id: taskId,
        body: "Which browser do you use?",
        expected_requester_email: null,
        wait_on_requester: true,
      });
      expect(asked.isError).toBe(false);
      expect(fake.serviceDesk.ticket.waitingOnRequester).toBe(true);
      const waitTool = (await client.listTools()).tools.find(
        (t) => t.name === "set_service_desk_ticket_waiting",
      );
      expect(waitTool?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false });
      const resumed = await call("set_service_desk_ticket_waiting", {
        workspace: "acme",
        task_id: taskId,
        waiting: false,
      });
      expect(resumed.isError).toBe(false);
      expect(fake.serviceDesk.ticket.waitingOnRequester).toBe(false);
    } finally {
      await close();
    }
  });

  it("requires Tasks alongside the service desk, for replies too", async () => {
    const { client, close } = await connect({
      modules: ["intake", "service_desk"],
      enable: ["service_desk.reply"],
    });
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain("list_service_desk_tickets");
      expect(names).not.toContain("reply_to_service_desk_ticket");
    } finally {
      await close();
    }
  });
});
