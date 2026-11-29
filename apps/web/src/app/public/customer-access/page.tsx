import type { Metadata } from "next";
import { CustomerAccess } from "./customer-access";

export const metadata: Metadata = {
  title: "Customer access",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function CustomerAccessPage() {
  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-10 sm:px-8">
      <h1 className="text-2xl font-semibold">Customer access</h1>
      <CustomerAccess />
    </main>
  );
}
