import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getAssistantChatCount, getAssistantKeys, getAssistantSettings, getBootstrap } from "@/lib/api";
import { ChatHistory } from "./chat-history";
import { KeysManager } from "./keys-manager";

export const metadata: Metadata = { title: "Assistant" };

export default async function AssistantSettingsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const [{ keys }, { settings }, chatCount, boot] = await Promise.all([
    getAssistantKeys(),
    getAssistantSettings(),
    getAssistantChatCount(slug),
    getBootstrap(slug),
  ]);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Assistant</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <KeysManager keys={keys} settings={settings} />
        <ChatHistory total={chatCount} retentionMonths={boot.workspace.assistantRetentionMonths} />
      </div>
    </>
  );
}
