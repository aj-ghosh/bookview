// BookView Stage 2 — web app configuration.
//
// SUPABASE_ANON_KEY is the project's *anon public* key (Supabase
// dashboard -> Settings -> API). It is safe to ship in the page: Row
// Level Security does the real guarding. It is intentionally left
// EMPTY in this build — Ellie/AJ paste it in when the backend is
// deployed. While it is empty, app.html runs in local demo mode
// (exactly the v4.1 prototype behavior, data in the browser only).
window.BOOKVIEW_CONFIG = {
  SUPABASE_URL: "https://uclbztprfbktbklqjjqf.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVjbGJ6dHByZmJrdGJrbHFqanFmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYzMjcwODgsImV4cCI6MjExMTkwMzA4OH0.vJzsYlnoYaOOAJqM6XBPZ64dfiR--rjU3cyyabTw8o4",
  VA_FUNCTION: "va",
  // Stripe: TEST mode only, and switched OFF for Phase 1. No checkout
  // is reachable while this is false, and the billing Edge Function
  // independently refuses every request until its own flag is set.
  STRIPE_ENABLED: false,
  STRIPE_PUBLISHABLE_KEY_TEST: ""
};
