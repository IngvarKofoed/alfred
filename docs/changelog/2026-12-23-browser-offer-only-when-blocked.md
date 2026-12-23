# The agent offers its browser only at a sign-in screen or CAPTCHA

The agent now asks you to take over (`browser_request_takeover`) as soon as a sign-in screen or a CAPTCHA blocks its task, rather than only describing it, and doesn't ask at any other time. `browser_show_user` is now only for when you ask to see or watch the browser. This narrows what `open-browser-from-chat` let the agent decide for itself.

## Detail
- **Prompt-only change:** the browser line in `runner.ts` `preamble` and the two tools' descriptions. No code path enforces it; whether a page is a sign-in screen is the model's call.
- **Not verified live** with a model against a real sign-in page; 272 backend tests pass.
