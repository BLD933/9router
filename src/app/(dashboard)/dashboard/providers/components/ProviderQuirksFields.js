"use client";

import PropTypes from "prop-types";
import { Select } from "@/shared/components";

const AUTH_SCHEME_OPTIONS = [
  { value: "bearer", label: "Bearer token" },
  { value: "raw", label: "Raw token" },
];

export default function ProviderQuirksFields({ value, onChange }) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border p-3">
      <div>
        <h3 className="text-sm font-semibold">Auth & request quirks</h3>
        <p className="text-xs text-text-muted">Optional provider-specific authentication, headers, and JSON body changes.</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Auth header name
          <input
            value={value.authHeaderName}
            onChange={(event) => onChange("authHeaderName", event.target.value)}
            placeholder="Authorization or api-key"
            className="rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary focus:border-primary focus:outline-none"
          />
          
          {"Header name only (e.g. Authorization, api-key) — never paste the API key here."}
          
        </label>
        <Select
          label="Auth token scheme"
          options={AUTH_SCHEME_OPTIONS}
          value={value.authHeaderScheme}
          onChange={(event) => onChange("authHeaderScheme", event.target.value)}
        />
      </div>
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        Custom headers (JSON object)
        <textarea
          value={value.customHeadersJson}
          onChange={(event) => onChange("customHeadersJson", event.target.value)}
          rows={3}
          spellCheck={false}
          placeholder={'{ "X-Provider-Mode": "fast" }'}
          className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-text-primary focus:border-primary focus:outline-none"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        Body fields to inject (JSON object)
        <textarea
          value={value.bodyInjectJson}
          onChange={(event) => onChange("bodyInjectJson", event.target.value)}
          rows={3}
          spellCheck={false}
          placeholder={'{ "custom_mode": true }'}
          className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-text-primary focus:border-primary focus:outline-none"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        Body fields to strip (comma or newline separated)
        <textarea
          value={value.bodyStripText}
          onChange={(event) => onChange("bodyStripText", event.target.value)}
          rows={2}
          spellCheck={false}
          placeholder="frequency_penalty, presence_penalty"
          className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-text-primary focus:border-primary focus:outline-none"
        />
      </label>
    </section>
  );
}

ProviderQuirksFields.propTypes = {
  value: PropTypes.shape({
    authHeaderName: PropTypes.string.isRequired,
    authHeaderScheme: PropTypes.oneOf(["bearer", "raw"]).isRequired,
    customHeadersJson: PropTypes.string.isRequired,
    bodyInjectJson: PropTypes.string.isRequired,
    bodyStripText: PropTypes.string.isRequired,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
};
