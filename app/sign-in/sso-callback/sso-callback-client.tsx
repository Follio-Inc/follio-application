'use client';

import { AuthenticateWithRedirectCallback } from '@clerk/nextjs';

export default function SSOCallbackClient() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <div className="flex flex-col items-center gap-5 text-center">
        <div className="h-7 w-7 animate-spin rounded-full border-2 border-border border-t-primary" />
        <div className="space-y-1">
          <p className="text-section-title">Signing you in</p>
          <p className="text-sm text-muted-foreground">Hold tight while we verify your account.</p>
        </div>
        {/*
          Clerk’s bot protection runs on sign-up, and an OAuth *sign-in* by
          someone with no Follio account becomes one: clerk-js transfers the
          attempt to a sign-up while this page is mounted. Legacy Smart CAPTCHA
          looks for this element by id at that moment; without it, it falls back
          to the invisible widget and logs a warning. The sign-up form carries
          the same element for the email path.

          Empty until the widget is needed, and rendered unconditionally so it
          exists before the callback runs. Nothing else about this page changes.
        */}
        <div id="clerk-captcha" />
      </div>
      <AuthenticateWithRedirectCallback />
    </main>
  );
}
