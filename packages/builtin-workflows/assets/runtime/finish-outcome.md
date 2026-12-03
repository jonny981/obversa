---
description: Record the owner's decision and close this outcome session; waits for Claude to finish replying
argument-hint: approve | send-back <instructions> | stop
allowed-tools: mcp__session_finish__finish
---

The owner's arguments are: $ARGUMENTS

If the arguments are empty, ask once: “Which outcome should I record? Type /finish approve, /finish send-back followed by your instructions, or /finish stop.” Then wait.

Otherwise call mcp__session_finish__finish with the exact arguments the owner supplied. Preserve the send-back instructions word for word. The host records the decision and closes this session.
