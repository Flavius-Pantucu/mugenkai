import type { Metadata } from "next";
import { Footer } from "@/components/Footer";

export const metadata: Metadata = { title: "Privacy Policy" };

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-ink pt-24">
      <div className="mx-auto max-w-3xl space-y-5 px-4 pb-16 text-sm leading-relaxed text-zinc-300 sm:px-6">
        <h1 className="text-3xl font-bold text-white">Privacy Policy</h1>
        <p>
          We store only the information required to operate your account: your email address, username, hashed password, watchlist entries, watch/read progress,
          and comments you choose to post.
        </p>
        <p className="text-zinc-400">
          Session tokens are stored in HttpOnly cookies and hashed in our database. We do not sell personal data or share it with third-party advertisers. Traffic to this site passes through Cloudflare, which also checks the
          sign-up and password-reset forms for bots (Turnstile).
        </p>
        <h2 className="pt-2 text-lg font-semibold text-white">Analytics</h2>
        <p>
          If you accept analytics cookies, we use Google Analytics to count page views and see how the site is used. Google Analytics sets cookies
          (<code>_ga</code>, <code>_ga_*</code>) and receives your IP address, browser details and the pages you visit; Google processes this data under its
          own privacy policy. Nothing is loaded if you decline or haven't chosen yet. You can change your choice at any time with &ldquo;Cookie settings&rdquo;
          at the bottom of every page, which also removes the analytics cookies.
        </p>
      </div>
      <Footer />
    </div>
  );
}
