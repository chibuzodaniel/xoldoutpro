"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { rules, useAuthFlow, type AuthFailure } from "@/lib/auth/useAuthFlow";
import { returnTo } from "@/lib/returnTo";
import { useInstallGuide } from "@/components/pwa/InstallGuideProvider";
import "@/app/(auth)/join.css";

// /signup and /login (explicit ask 2026-11-16; rebuilt 2026-12-01 to the new
// design, xoldOutpro/"WhatsApp Image 2026-11-30 at 19.03.24.jpeg"): XO mark +
// wordmark, "Monetize your talent", one card with Create account / Sign in
// pill tabs, Google first, icon fields (email, password with show/hide), the
// password rule as a plain hint, and a "You're in" screen before going on.
// No name field in the new design: the account starts with the part of the
// email before the @, and onboarding (where every new account goes next)
// asks for the display name. Styles: app/(auth)/join.css, scoped under .xj.

type Mode = "signup" | "signin";
type FieldName = "email" | "pass" | "code";

const PASSWORD_HINT = "At least 8 characters, with a letter and a number";

const Icon = {
  mail: (
    <svg viewBox="0 0 24 24" aria-hidden>
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="M4 7l8 6 8-6" />
    </svg>
  ),
  lock: (
    <svg viewBox="0 0 24 24" aria-hidden>
      <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
      <path d="M8 10.5V8a4 4 0 018 0v2.5" />
      <circle cx="12" cy="15.5" r="1.3" fill="currentColor" stroke="none" />
    </svg>
  ),
  key: (
    <svg viewBox="0 0 24 24" aria-hidden>
      <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  ),
};

export function JoinCard({ initialMode }: { initialMode: Mode }) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [next, setNext] = useState("/discover");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the address once on the client
    setNext(returnTo(new URLSearchParams(window.location.search).get("next")));
  }, []);
  const flow = useAuthFlow(next);
  const installGuide = useInstallGuide();

  const [email, setEmail] = useState("");
  const [pass, setPass] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({});
  const [banner, setBanner] = useState<{ kind: "err" | "info"; text: string; swap?: Mode } | null>(null);
  const [busy, setBusy] = useState<null | "form" | "google">(null);
  const [done, setDone] = useState<{ title: string; go: () => void } | null>(null);
  const [deleted, setDeleted] = useState<string | null>(null);
  // Sign-up email code (2026-11-17): the address it went to, and what was typed.
  const [codeFor, setCodeFor] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const codeRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const focusField = (f: FieldName) => (f === "email" ? emailRef : f === "code" ? codeRef : passRef).current?.focus();

  const up = mode === "signup";
  const ruleFor = (f: FieldName) => (f === "email" ? rules.email : f === "code" ? rules.code : up ? rules.newPassword : rules.password);
  const values: Record<FieldName, string> = { email, pass, code };
  const codeSent = up && codeFor !== null && codeFor === email.trim().toLowerCase();
  // Starting name until onboarding asks for the real one.
  const nameFromEmail = email.trim().split("@")[0].slice(0, 80) || "XOLDOUT fan";

  function check(f: FieldName, v = values[f]) {
    const msg = ruleFor(f)(v);
    setErrors((e) => ({ ...e, [f]: msg }));
    setTouched((t) => ({ ...t, [f]: true }));
    return !msg;
  }

  function switchMode(m: Mode) {
    setMode(m);
    setBanner(null);
    setErrors({});
    setTouched({});
  }

  // "You're in" for a moment, then on into the app (or onboarding for new accounts).
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(done.go, 2200);
    return () => clearTimeout(t);
  }, [done]);

  function fail(r: AuthFailure) {
    setBusy(null);
    if (r.code === "deleted" && r.deletedHandle) return setDeleted(r.deletedHandle);
    if (r.field && r.field.name !== "code") setErrors((e) => ({ ...e, [r.field!.name === "password" ? "pass" : r.field!.name]: r.field!.message }));
    if (r.field?.name === "code") return setErrors((e) => ({ ...e, code: r.field!.message }));
    setBanner({
      kind: "err",
      text: r.code === "email_taken" ? "That email already has an account." : r.message,
      swap: r.code === "email_taken" ? "signin" : undefined,
    });
  }

  function finish(displayName: string | null, isNew: boolean, go: () => void) {
    const first = (displayName ?? "").trim().split(" ")[0];
    setDone({ title: isNew ? `You're in${first ? `, ${first}` : ""}.` : `Welcome back${first ? `, ${first}` : ""}.`, go });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBanner(null);
    const fields: FieldName[] = ["email", "pass"];
    const bad = fields.filter((f) => !check(f));
    if (bad.length) return focusField(bad[0]);
    if (up && !codeSent) return sendCode();
    if (up && !check("code")) return focusField("code");
    setBusy("form");
    const r = up ? await flow.signUp(nameFromEmail, email, pass, code) : await flow.signIn(email, pass);
    if (!r.ok) return fail(r);
    setBusy(null);
    // A new email account's name is only a placeholder from the email, so no "You're in, <name>".
    finish(up ? null : r.name, up, r.go);
  }

  async function sendCode() {
    setBusy("form");
    const r = await flow.sendSignupCode(nameFromEmail, email);
    if (!r.ok) return fail(r);
    setBusy(null);
    setCode("");
    setErrors((e) => ({ ...e, code: "" }));
    setCodeFor(email.trim().toLowerCase());
    setBanner({ kind: "info", text: `We sent a 6-digit code to ${email.trim()}. Check your inbox and spam folder.` });
    requestAnimationFrame(() => codeRef.current?.focus());
  }

  async function google() {
    if (busy) return;
    setBanner(null);
    setBusy("google");
    const r = await flow.google(mode);
    if (!r.ok) return fail(r);
    setBusy(null);
    finish(r.name, up, r.go);
  }

  async function forgot() {
    if (!check("email")) return focusField("email");
    const r = await flow.sendReset(email);
    setBanner({ kind: r.ok ? "info" : "err", text: r.ok ? `Reset link sent to ${email.trim()} if it has an account. Check your inbox.` : r.message });
  }

  const fieldClass = (f: FieldName) => `field ${errors[f] ? "invalid" : touched[f] && values[f] ? "valid" : ""}`;
  const cta = up ? (codeSent ? "Verify and create account" : "Send code") : "Sign in";

  return (
    <div className="xj">
      <span className="deco deco-top" aria-hidden />
      <span className="deco deco-bottom" aria-hidden />
      <main className="wrap">
        <Link href="/" className="brand" aria-label="XOLDOUT home">
          <span className="mark">
            {/* eslint-disable-next-line @next/next/no-img-element -- static logo, already small */}
            <img src="/xoldout-icon-transparent.png" alt="" />
          </span>
          <span className="wordmark">XOLDOUT</span>
        </Link>

        <p className="eyebrow">Monetize your talent</p>
        <h1 className="tagline">
          {up ? (
            <>
              Join the independent scene. <span>Takes 10 seconds.</span>
            </>
          ) : (
            <>
              Welcome back. <span>Your scene is waiting.</span>
            </>
          )}
        </h1>

        <section className="card">
          {deleted ? (
            <div className="done show">
              <h2>You deleted this account</h2>
              <p>It&apos;s still within its 45-day recovery window, so you can get it back.</p>
              <Link className="cta" href={`/recoveraccount/${deleted}`} style={{ textDecoration: "none" }}>
                Recover my account
              </Link>
            </div>
          ) : done ? (
            <div className="done show" aria-live="polite">
              <div className="check">
                <svg viewBox="0 0 24 24">
                  <path d="M5 12.5l4.5 4.5L19 7.5" />
                </svg>
              </div>
              <h2>{done.title}</h2>
              <p>{up ? "Let's set up your profile…" : "Taking you to your feed…"}</p>
              <button className="cta" type="button" onClick={done.go}>
                Continue
              </button>
            </div>
          ) : (
            <div>
              <div className="tabs" data-mode={mode} role="tablist">
                <div className="pill" />
                <button type="button" role="tab" aria-selected={up} onClick={() => switchMode("signup")}>
                  Create account
                </button>
                <button type="button" role="tab" aria-selected={!up} onClick={() => switchMode("signin")}>
                  Sign in
                </button>
              </div>

              <button className="google" type="button" onClick={google} disabled={Boolean(busy)}>
                <svg viewBox="0 0 48 48" aria-hidden>
                  <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z" />
                  <path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 6.9-10.3 6.9-17.7z" />
                  <path fill="#FBBC05" d="M10.5 28.7a14.5 14.5 0 0 1 0-9.4l-7.9-6.1a24 24 0 0 0 0 21.6l7.9-6.1z" />
                  <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.1 1.4-4.9 2.3-8.2 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z" />
                </svg>
                <span>{busy === "google" ? "Connecting to Google…" : "Continue with Google"}</span>
              </button>

              <div className="or">or use email</div>

              {banner && (
                <div className={`banner ${banner.kind}`} role="alert">
                  {banner.text}{" "}
                  {banner.swap && (
                    <button type="button" onClick={() => switchMode(banner.swap!)}>
                      {banner.swap === "signin" ? "Sign in instead" : "Create one"}
                    </button>
                  )}
                </div>
              )}

              <form noValidate onSubmit={submit}>
                <div className={fieldClass("email")}>
                  <div className="box">
                    <span className="ico">{Icon.mail}</span>
                    <label htmlFor="xj-email" className="sr">
                      Email
                    </label>
                    <input
                      ref={emailRef}
                      id="xj-email"
                      type="email"
                      inputMode="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      autoComplete="email"
                      placeholder="Email"
                      value={email}
                      aria-invalid={errors.email ? true : undefined}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (errors.email) check("email", e.target.value);
                        if (banner?.kind === "err") setBanner(null);
                      }}
                      onBlur={() => email && check("email")}
                    />
                  </div>
                  <div className="msg">{errors.email}</div>
                </div>

                <div className={fieldClass("pass")}>
                  <div className="box">
                    <span className="ico">{Icon.lock}</span>
                    <label htmlFor="xj-pass" className="sr">
                      Password
                    </label>
                    <input
                      ref={passRef}
                      id="xj-pass"
                      type={showPass ? "text" : "password"}
                      autoComplete={up ? "new-password" : "current-password"}
                      placeholder="Password"
                      value={pass}
                      aria-invalid={errors.pass ? true : undefined}
                      aria-describedby={up ? "xj-pass-hint" : undefined}
                      onChange={(e) => {
                        setPass(e.target.value);
                        if (errors.pass) check("pass", e.target.value);
                      }}
                      onBlur={() => pass && check("pass")}
                    />
                    <button className="eye" type="button" aria-label={showPass ? "Hide password" : "Show password"} aria-pressed={showPass} onClick={() => setShowPass((v) => !v)}>
                      <svg viewBox="0 0 24 24" aria-hidden>
                        <path d="M1.5 12S5.5 4.5 12 4.5 22.5 12 22.5 12 18.5 19.5 12 19.5 1.5 12 1.5 12z" />
                        <circle cx="12" cy="12" r="3.2" />
                        {showPass && <line x1="3" y1="3" x2="21" y2="21" />}
                      </svg>
                    </button>
                  </div>
                  {errors.pass ? <div className="msg">{errors.pass}</div> : up && <div id="xj-pass-hint" className="hint">{PASSWORD_HINT}</div>}
                </div>

                {codeSent && (
                  <div className={fieldClass("code")}>
                    <div className="box">
                      <span className="ico">{Icon.key}</span>
                      <label htmlFor="xj-code" className="sr">
                        6-digit code from your email
                      </label>
                      <input
                        ref={codeRef}
                        id="xj-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        placeholder="6-digit code from your email"
                        value={code}
                        aria-invalid={errors.code ? true : undefined}
                        onChange={(e) => {
                          const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                          setCode(v);
                          if (errors.code) check("code", v);
                        }}
                      />
                    </div>
                    <div className="msg">{errors.code}</div>
                    <div className="row">
                      <a role="button" tabIndex={0} onClick={() => !busy && sendCode()} onKeyDown={(e) => e.key === "Enter" && !busy && sendCode()}>
                        Send a new code
                      </a>
                    </div>
                  </div>
                )}

                {!up && (
                  <div className="row">
                    <a role="button" tabIndex={0} onClick={forgot} onKeyDown={(e) => e.key === "Enter" && forgot()}>
                      Forgot password?
                    </a>
                  </div>
                )}

                <button className={`cta ${busy === "form" ? "loading" : ""}`} type="submit" disabled={Boolean(busy)}>
                  <span className="spin" />
                  <span>{cta}</span>
                </button>
              </form>

              <p className="legal">
                By continuing you agree to our <Link href="/legal/terms">Terms</Link> and <Link href="/legal/privacy">Privacy Policy</Link>.
              </p>
            </div>
          )}
        </section>

        {/* The install steps lived on the old sign-up page (explicit ask); kept as one quiet link. */}
        <p className="install">
          <button type="button" onClick={() => (installGuide.canInstall ? installGuide.promptInstall() : installGuide.open())}>
            Install the XOLDOUT app on your phone
          </button>
        </p>
      </main>
    </div>
  );
}
