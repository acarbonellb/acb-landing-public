import type { Metadata } from "next";
import { Window } from "@/components/ui";
import { profile } from "@/shared/profile";

// Replaces what the layout says about the home page (title, description,
// canonical URL, cards). Next adds the `noindex` itself.
export const metadata: Metadata = {
  title: `Page not found · ${profile.name}`,
  description: null,
  alternates: null,
  openGraph: null,
  twitter: null,
};

// Exported as `404.html`, which Hosting serves for every unknown address.
// Next sends this file with the home page too, so it imports no Client
// Component. The link is a plain `<a>` because `next/link` is one.
export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-4 py-12 sm:px-6">
      <Window title="404.txt">
        <h1 className="font-sans text-3xl font-semibold text-fg sm:text-4xl">Page not found</h1>
        <p className="mt-4 text-sm leading-relaxed">
          There is no page at this address. Everything on this site is on the home page.
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- see above */}
        <a
          href="/"
          className="mt-6 inline-block rounded border border-blue bg-blue px-4 py-2 text-sm font-bold text-bg"
        >
          Go to the home page
        </a>
      </Window>
    </main>
  );
}
