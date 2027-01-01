"use client";

import PropTypes from "prop-types";
import { useState, useEffect } from "react";
import { Button, Badge, Input, Modal, Select, Tooltip } from "@/shared/components";
import HeaderFormModal from "./HeaderFormModal";
import HeaderImportExportModal from "./HeaderImportExportModal";

// Prefilled test payload — mirrors the probe body /api/models/test sends
// (max_tokens 1024: reasoning models burn budget on CoT, see issue #3010).
const DEFAULT_TEST_PAYLOAD = {
  messages: [{ role: "user", content: "ping" }],
  max_tokens: 1024,
  stream: false,
};

export default function EditCompatibleNodeModal({ isOpen, node, onSave, onClose, isAnthropic }) {
  const [formData, setFormData] = useState({
    name: "",
    prefix: "",
    apiType: "chat",
    baseUrl: "https://api.openai.com/v1",
  });
  const [customHeaders, setCustomHeaders] = useState([]);
  const [fallbackHeaders, setFallbackHeaders] = useState([]);
  const [renameHeaders, setRenameHeaders] = useState([]);
  const [saving, setSaving] = useState(false);
  const [checkKey, setCheckKey] = useState("");
  const [checkModelId, setCheckModelId] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [headerForm, setHeaderForm] = useState({ open: false, mode: "add", index: null, target: "custom" });
  const [importExportOpen, setImportExportOpen] = useState(false);
  const [testPayloadText, setTestPayloadText] = useState("");
  const [impersonateHarness, setImpersonateHarness] = useState(false);
  const [harness, setHarness] = useState("omp");
  const [forceTls13Ciphers, setForceTls13Ciphers] = useState(false);
  const [maxConcurrency, setMaxConcurrency] = useState("");
  const [requestsPerMinute, setRequestsPerMinute] = useState("");
  const [forwardAllHeaders, setForwardAllHeaders] = useState(false);
  const [autoImpersonateUpstream, setAutoImpersonateUpstream] = useState(false);
  const [tlsPreset, setTlsPreset] = useState("off");
  const [tlsCustom, setTlsCustom] = useState({ browser: "", os: "", cipherList: "" });
  const [tlsIncludeBrowserHeaders, setTlsIncludeBrowserHeaders] = useState(false);
  const [tlsHttp2, setTlsHttp2] = useState(false);

  function hydrateTlsEmulation(tlsEmulation) {
    if (!tlsEmulation || typeof tlsEmulation !== "object") {
      setTlsPreset("off");
      setTlsCustom({ browser: "", os: "", cipherList: "" });
      setTlsIncludeBrowserHeaders(false);
      setTlsHttp2(false);
      return;
    }
    const { preset, browser, os, cipherList, includeBrowserHeaders, http2 } = tlsEmulation;
    setTlsIncludeBrowserHeaders(includeBrowserHeaders === true);
    setTlsHttp2(http2 === true);
    if (preset) {
      setTlsPreset(preset);
      setTlsCustom({ browser: "", os: "", cipherList: "" });
    } else {
      setTlsPreset(browser ? "custom" : "off");
      setTlsCustom({ browser: browser || "", os: os || "", cipherList: cipherList || "" });
    }
  }

  useEffect(() => {
    if (node) {
      setFormData({
        name: node.name || "",
        prefix: node.prefix || "",
        apiType: node.apiType || "chat",
        baseUrl: node.baseUrl || (isAnthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"),
      });
      setCustomHeaders(Array.isArray(node.customHeaders) ? node.customHeaders.map((h) => ({ ...h })) : []);
      setFallbackHeaders(Array.isArray(node.fallbackHeaders) ? node.fallbackHeaders.map((h) => ({ ...h })) : []);
      setRenameHeaders(Array.isArray(node.renameHeaders) ? node.renameHeaders.map((h) => ({ ...h })) : []);
      setTestPayloadText(JSON.stringify(node.testPayload || DEFAULT_TEST_PAYLOAD, null, 2));
      setImpersonateHarness(!!node.impersonateHarness);
      setHarness(node.impersonateHarness || "omp");
      setForceTls13Ciphers(node.forceTls13Ciphers === true);
      setMaxConcurrency(node.maxConcurrency != null ? String(node.maxConcurrency) : "");
      setRequestsPerMinute(node.requestsPerMinute != null ? String(node.requestsPerMinute) : "");
      setForwardAllHeaders(node.forwardAllHeaders === true);
      setAutoImpersonateUpstream(node.autoImpersonateUpstream === true);
      hydrateTlsEmulation(node.tlsEmulation);
    }
  }, [node, isAnthropic]);

  const apiTypeOptions = [
    { value: "chat", label: "Chat Completions" },
    { value: "responses", label: "Responses API" },
  ];

  const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  const isInvalidHeaderName = (name) => name.trim() !== "" && !HEADER_NAME_RE.test(name.trim());
  // Rename rows hold header names on both sides, so `value` is validated too.
  const hasInvalidHeader =
    [...customHeaders, ...fallbackHeaders].some((h) => isInvalidHeaderName(h.name))
    || renameHeaders.some((h) => {
      const from = h.name.trim();
      const to = h.value.trim();
      if (!from && !to) return false;
      return isInvalidHeaderName(from) || isInvalidHeaderName(to);
    });

  const rowsFor = (target) => (target === "fallback" ? fallbackHeaders : target === "rename" ? renameHeaders : customHeaders);
  const setRowsFor = (target, updater) => {
    if (target === "fallback") setFallbackHeaders(updater);
    else if (target === "rename") setRenameHeaders(updater);
    else setCustomHeaders(updater);
  };

  const removeHeader = (target, index) => setRowsFor(target, (rows) => rows.filter((_, i) => i !== index));
  const openAddHeader = (target) => setHeaderForm({ open: true, mode: "add", index: null, target });
  const openEditHeader = (target, index) => setHeaderForm({ open: true, mode: "edit", index, target });
  const closeHeaderForm = () => setHeaderForm((f) => ({ ...f, open: false, index: null }));

  const submitHeaderForm = (row) => {
    const { target, mode, index } = headerForm;
    setRowsFor(target, (rows) => {
      if (mode === "edit" && index != null) {
        return rows.map((r, i) => (i === index ? row : r));
      }
      // add: replace an existing same-name (case-insensitive) row, else append
      const lower = row.name.toLowerCase();
      const existingIdx = rows.findIndex((r) => r.name.trim().toLowerCase() === lower);
      if (existingIdx >= 0) return rows.map((r, i) => (i === existingIdx ? row : r));
      return [...rows, row];
    });
    closeHeaderForm();
  };

  // Whole-set import: each key present replaces that list entirely, so an
  // exported file round-trips exactly. Omitted keys are left untouched.
  const handleImportAllHeaders = ({ requestHeaders, fallbackHeaders: fb, renameHeaders }) => {
    if (Array.isArray(requestHeaders)) setCustomHeaders(requestHeaders);
    if (Array.isArray(fb)) setFallbackHeaders(fb);
    if (Array.isArray(renameHeaders)) setRenameHeaders(renameHeaders);
  };

  const normalizeRows = (rows) =>
    rows
      .filter((h) => h.name.trim() !== "")
      .map((h) => ({ name: h.name.trim(), value: h.value, ttlMinutes: h.ttlMinutes ?? null }));

  const formatPersist = (ttl) => (ttl === null || ttl === undefined ? "-" : ttl === 0 ? "Permanent" : `${ttl} min`);

  // Shared table for the Request / Fallback Headers lists and the Rename list
  // (same row shape: `name` = From, `value` = To for renames).
  const renderHeaderTable = (target, rows, emptyText, showPersist, labels = {}) => (
    <div className="border border-border-subtle rounded-[10px] overflow-hidden">
      {/* table-fixed keeps columns within the container so the Actions column
          can never be pushed out of view by a long value or "Permanent". */}
      <table className="w-full text-sm table-fixed">
        <thead className="bg-surface-2 text-text-muted">
          <tr>
            <th className={`text-left font-medium px-3 py-2 ${showPersist ? "w-[28%]" : "w-[32%]"}`}>{labels.from || "Name"}</th>
            <th className="text-left font-medium px-3 py-2">{labels.to || "Value"}</th>
            {showPersist && <th className="text-left font-medium px-3 py-2 w-[92px]">Persist</th>}
            <th className="text-right font-medium px-3 py-2 w-[96px]">Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={showPersist ? 4 : 3} className="px-3 py-4 text-center text-text-muted">{emptyText}</td>
            </tr>
          )}
          {rows.map((h, i) => (
            <tr key={i} className="border-t border-border-subtle">
              <td className="px-3 py-2 font-mono truncate" title={h.name}>{h.name}</td>
              <td className="px-3 py-2 truncate" title={h.value}>{h.value}</td>
              {showPersist && <td className="px-3 py-2 truncate">{formatPersist(h.ttlMinutes)}</td>}
              <td className="px-3 py-2">
                <div className="flex items-center justify-end gap-1">
                  <Tooltip text="Edit" position="top">
                    <Button type="button" variant="ghost" size="sm" icon="edit" className="!px-2" onClick={() => openEditHeader(target, i)} />
                  </Tooltip>
                  <Tooltip text="Delete" position="top">
                    <Button type="button" variant="ghost" size="sm" icon="delete" className="!px-2" onClick={() => removeHeader(target, i)} />
                  </Tooltip>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  // Empty textarea → no custom payload (built-in probe body is used).
  const parseTestPayload = () => {
    if (!testPayloadText.trim()) return { value: null, error: null };
    try {
      const parsed = JSON.parse(testPayloadText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { value: null, error: "Payload must be a JSON object" };
      }
      return { value: parsed, error: null };
    } catch (e) {
      return { value: null, error: `Invalid JSON: ${e.message}` };
    }
  };
  const { value: testPayloadValue, error: testPayloadError } = parseTestPayload();

  const handleSubmit = async () => {
    // The JSON textarea is hidden while impersonating, so its parse error must
    // not block a save the user cannot see a reason for.
    if (!formData.name.trim() || !formData.prefix.trim() || !formData.baseUrl.trim() || hasInvalidHeader || (!impersonateHarness && testPayloadError)) return;
    setSaving(true);
    try {
      const payload = {
        name: formData.name,
        prefix: formData.prefix,
        baseUrl: formData.baseUrl,
      };
      if (!isAnthropic) {
        payload.apiType = formData.apiType;
      }
      if (!isAnthropic) {
        payload.testPayload = testPayloadValue;
        payload.impersonateHarness = impersonateHarness ? harness : null;
        payload.forceTls13Ciphers = forceTls13Ciphers;
      }
      // TLS emulation applies to both compatible types; forceTls13Ciphers is
      // the openai-compatible-only fallback knob.
      payload.tlsEmulation = buildTlsEmulationConfig();
      payload.maxConcurrency = maxConcurrency.trim() === "" ? null : Number(maxConcurrency);
      payload.requestsPerMinute = requestsPerMinute.trim() === "" ? null : Number(requestsPerMinute);
      payload.forwardAllHeaders = forwardAllHeaders;
      payload.autoImpersonateUpstream = autoImpersonateUpstream;
      payload.customHeaders = normalizeRows(customHeaders);
      payload.fallbackHeaders = normalizeRows(fallbackHeaders).map(({ name, value }) => ({ name, value }));
      payload.renameHeaders = renameHeaders
        .filter((h) => h.name.trim() !== "" && h.value.trim() !== "")
        .map((h) => ({ name: h.name.trim(), value: h.value.trim() }));
      await onSave(payload);
    } finally {
      setSaving(false);
    }
  };
  function buildTlsEmulationConfig() {
    if (!tlsPreset || tlsPreset === "off") return null;
    const extra = {
      ...(tlsIncludeBrowserHeaders ? { includeBrowserHeaders: true } : {}),
      ...(tlsHttp2 ? { http2: true } : {}),
    };
    if (tlsPreset === "custom") {
      const config = {
        ...(tlsCustom.browser.trim() ? { browser: tlsCustom.browser.trim() } : {}),
        ...(tlsCustom.os.trim() ? { os: tlsCustom.os.trim() } : {}),
        ...(tlsCustom.cipherList.trim() ? { cipherList: tlsCustom.cipherList.trim() } : {}),
        ...extra,
      };
      // Empty custom fields are not a config: fall back to native TLS instead
      // of persisting an object the server would drop.
      return Object.keys(config).length ? config : null;
    }
    return { preset: tlsPreset, ...extra };
  }

  const handleValidate = async () => {
    setValidating(true);
    try {
      const res = await fetch("/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: formData.baseUrl,
          apiKey: checkKey,
          type: isAnthropic ? "anthropic-compatible" : "openai-compatible",
          modelId: checkModelId.trim() || undefined,
          testPayload: isAnthropic ? undefined : testPayloadValue,
          impersonateHarness: impersonateHarness ? harness : undefined,
          forceTls13Ciphers,
          tlsEmulation: buildTlsEmulationConfig(),
        }),
      });
      const data = await res.json();
      setValidationResult(data.valid ? "success" : "failed");
    } catch {
      setValidationResult("failed");
    } finally {
      setValidating(false);
    }
  };

  if (!node) return null;

  return (
    <Modal isOpen={isOpen} title={`Edit ${isAnthropic ? "Anthropic" : "OpenAI"} Compatible`} onClose={onClose} disableEscape={headerForm.open} closeOnOverlay={!headerForm.open}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={`${isAnthropic ? "Anthropic" : "OpenAI"} Compatible (Prod)`}
          hint="Required. A friendly label for this node."
        />
        <Input
          label="Prefix"
          value={formData.prefix}
          onChange={(e) => setFormData({ ...formData, prefix: e.target.value })}
          placeholder={isAnthropic ? "ac-prod" : "oc-prod"}
          hint="Required. Used as the provider prefix for model IDs."
        />
        {!isAnthropic && (
          <Select
            label="API Type"
            options={apiTypeOptions}
            value={formData.apiType}
            onChange={(e) => setFormData({ ...formData, apiType: e.target.value })}
          />
        )}
        <Input
          label="Base URL"
          value={formData.baseUrl}
          onChange={(e) => setFormData({ ...formData, baseUrl: e.target.value })}
          placeholder={isAnthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"}
          hint={`Use the base URL (ending in /v1) for your ${isAnthropic ? "Anthropic" : "OpenAI"}-compatible API.`}
        />
        <div className="flex gap-2">
          <Input
            label="Max Concurrency"
            type="number"
            min={1}
            max={1000}
            step={1}
            value={maxConcurrency}
            onChange={(e) => setMaxConcurrency(e.target.value)}
            placeholder="Auto"
            className="flex-1"
            hint="Auto = no limit. Applies per API key of this provider."
          />
          <Input
            label="Requests per Minute"
            type="number"
            min={1}
            max={100000}
            step={1}
            value={requestsPerMinute}
            onChange={(e) => setRequestsPerMinute(e.target.value)}
            placeholder="Auto"
            className="flex-1"
            hint="Auto = no limit. Sliding 60 second window."
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="flex items-start gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={forwardAllHeaders}
              onChange={(e) => setForwardAllHeaders(e.target.checked)}
              className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
            />
            <span className="text-sm font-medium">Forward All Headers</span>
          </label>
          <p className="text-xs text-neutral-500">
            Replace the whole outgoing header set with the headers 9router received. Auth,
            cookie and hop-by-hop headers are dropped; Request Headers still override, and
            Fallback Headers only fill headers the client did not send. Also applies when
            fetching the model list.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">Request Headers</label>
            <Button type="button" variant="secondary" onClick={() => openAddHeader("custom")}>
              + Add
            </Button>
          </div>
          {renderHeaderTable("custom", customHeaders, "No custom headers", true)}
          <p className="text-xs text-neutral-500">
            Overrides preset headers of the same name. Persist reuses the resolved
            value per connection (0 minutes = permanent, until restart).
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">Fallback Headers</label>
            <Button type="button" variant="secondary" onClick={() => openAddHeader("fallback")}>
              + Add
            </Button>
          </div>
          {renderHeaderTable("fallback", fallbackHeaders, "No fallback headers", false)}
          <p className="text-xs text-neutral-500">
            Default values: sent when the matching Request Header is unset, empty, or its{' '}
            <code>{"{forward:Name}"}</code> source header is absent. With Forward All Headers
            on, a name the client sent is forwarded as-is and its fallback entry is skipped.
            Same tags work here, including <code>{"{forward:Name}"}</code>.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">Rename Headers</label>
            <Button type="button" variant="secondary" onClick={() => openAddHeader("rename")}>
              + Add
            </Button>
          </div>
          {renderHeaderTable("rename", renameHeaders, "No rename rules", false, { from: "From", to: "To" })}
          <p className="text-xs text-neutral-500">
            Rewrites the header name right before the request is sent. Matching is
            case-insensitive; the <code>To</code> spelling is exactly what upstream receives,
            so <code>user-agent → User-Agent</code> only fixes casing while{' '}
            <code>user-agent → X-Client</code> renames it. A rule whose <code>From</code> header
            is absent does nothing.
          </p>
        </div>
        <div className="flex justify-end">
          <Button type="button" variant="ghost" size="sm" icon="swap_horiz" onClick={() => setImportExportOpen(true)}>
            Import / Export Headers
          </Button>
        </div>
        <div className="flex gap-2">
          <Input
            label="API Key (for Check)"
            type="password"
            value={checkKey}
            onChange={(e) => setCheckKey(e.target.value)}
            className="flex-1"
          />
          <div className="pt-6">
            <Button onClick={handleValidate} disabled={!checkKey || validating || !formData.baseUrl.trim()} variant="secondary">
              {validating ? "Checking..." : "Check"}
            </Button>
          </div>
        </div>
        <Input
          label="Model ID (optional)"
          value={checkModelId}
          onChange={(e) => setCheckModelId(e.target.value)}
          placeholder="e.g. my-model-id"
          hint="If provider lacks /models endpoint, enter a model ID to validate via chat/completions instead."
        />
        {validationResult && (
          <Badge variant={validationResult === "success" ? "success" : "error"}>
            {validationResult === "success" ? "Valid" : "Invalid"}
          </Badge>
        )}
        {!isAnthropic && (
          <div className="flex flex-col gap-2">
            <label className="flex items-start gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={impersonateHarness}
                onChange={(e) => setImpersonateHarness(e.target.checked)}
                className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
              />
              <span className="text-sm font-medium">Impersonate Test Payload</span>
            </label>
            {impersonateHarness ? (
              <div className="flex flex-col gap-2">
                <Select
                  label="Harness"
                  value={harness}
                  onChange={(e) => setHarness(e.target.value)}
                  options={[
                    { value: "omp", label: "Oh My Pi (OMP)" },
                    { value: "opencode", label: "OpenCode" },
                    { value: "dsh", label: "DeepSeek Harness" },
                    { value: "hermes", label: "Hermes Agent" },
                  ]}
                />
                <p className="text-xs text-neutral-500">
                  &quot;Check&quot; sends the prompt, headers and TLS handshake that harness sends
                  when the user types &quot;Hello&quot;. The harness handshake applies only while
                  TLS emulation is Off; a configured preset still wins. The JSON test payload is
                  ignored while this is on.
                </p>
              </div>
            ) : (
              <>
                <label className="text-sm font-medium">Test Payload (JSON)</label>
                <textarea
                  className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[160px] focus:outline-none focus:ring-1 focus:ring-primary"
                  spellCheck={false}
                  value={testPayloadText}
                  onChange={(e) => setTestPayloadText(e.target.value)}
                  placeholder='{"messages":[{"role":"user","content":"ping"}],"max_tokens":1024}'
                />
                {testPayloadError ? (
                  <p className="text-xs text-red-500 break-words">{testPayloadError}</p>
                ) : (
                  <p className="text-xs text-neutral-500">
                    Sent as the probe body when testing this node&apos;s models. `model` and `stream`
                    are always set by the tester. Leave empty to use the built-in payload.
                  </p>
                )}
              </>
            )}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label className="flex items-start gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoImpersonateUpstream}
              onChange={(e) => setAutoImpersonateUpstream(e.target.checked)}
              className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
            />
            <span className="text-sm font-medium">Auto Impersonate Request Upstream</span>
          </label>
          <p className="text-xs text-neutral-500">
            Detect the calling harness from its User-Agent and send that harness&apos;s headers
            and TLS fingerprint upstream, keeping the request body. Unknown User-Agents are
            rejected with HTTP 400. Custom, fallback and rename headers are ignored while active.
          </p>
        </div>
        {!isAnthropic && (
          <div className="flex flex-col gap-1">
            <label className="flex items-start gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={forceTls13Ciphers}
                onChange={(e) => setForceTls13Ciphers(e.target.checked)}
                className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
              />
              <span className="text-sm font-medium">Direct TLS fingerprint</span>
            </label>
            <p className="text-xs text-neutral-500">
              Offer only TLS&nbsp;1.3 cipher suites on the direct path (proxies keep their own
              handshake); &quot;Check&quot; above uses the same fingerprint. An upstream that
              cannot negotiate TLS&nbsp;1.3 fails to connect.
            </p>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <Select
            label="TLS emulation (wreq-js)"
            value={tlsPreset}
            onChange={(e) => setTlsPreset(e.target.value)}
            options={[
              { value: "off", label: "Off (native Node TLS)" },
              { value: "grok", label: "Grok (Chrome 146, macOS)" },
              { value: "chrome_146", label: "Chrome 146 (macOS)" },
              { value: "chrome_146_win", label: "Chrome 146 (Windows)" },
              { value: "chrome_128", label: "Chrome 128 (Windows)" },
              { value: "firefox_128", label: "Firefox 128 (Windows)" },
              { value: "firefox_135", label: "Firefox 135 (Windows)" },
              { value: "safari_17", label: "Safari 17.4 (macOS)" },
              { value: "safari_ios_17", label: "Safari iOS 17.4 (iOS)" },
              { value: "edge_134", label: "Edge 134 (Windows)" },
              { value: "ohmpi", label: "Oh My Pi (Bun/BoringSSL)" },
              { value: "custom", label: "Custom (browser/os/cipher list)" },
            ]}
          />
          {tlsPreset === "custom" && (
            <div className="flex flex-col gap-1 pl-3 border-l border-neutral-700">
              <Input
                label="Browser profile"
                value={tlsCustom.browser}
                onChange={(e) => setTlsCustom({ ...tlsCustom, browser: e.target.value })}
                placeholder="chrome_146"
              />
              <Input
                label="OS"
                value={tlsCustom.os}
                onChange={(e) => setTlsCustom({ ...tlsCustom, os: e.target.value })}
                placeholder="macos / windows / linux / android / ios"
              />
              <Input
                label="Cipher list (OpenSSL names, colon-separated)"
                value={tlsCustom.cipherList}
                onChange={(e) => setTlsCustom({ ...tlsCustom, cipherList: e.target.value })}
                placeholder="ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384"
              />
              <p className="text-xs text-neutral-500">
                Layers on top of the browser profile when one is set. Use OpenSSL-style suite names
                (ECDHE-…); TLS1.3-only negotiation names are rejected by wreq-js.
              </p>
            </div>
          )}
          {tlsPreset !== "off" && (
            <label className="flex items-start gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={tlsIncludeBrowserHeaders}
                onChange={(e) => setTlsIncludeBrowserHeaders(e.target.checked)}
                className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
              />
              <span className="text-xs">
                Also send browser default headers (Accept-Language, Sec-Fetch-*, Priority, TE, UIR).
                Off keeps the request header set identical to the native path — only the TLS
                handshake changes. Ignored with a proxy, which owns its own handshake.
              </span>
            </label>
          )}
          {tlsPreset === "custom" && (
            <label className="flex items-start gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={tlsHttp2}
                onChange={(e) => setTlsHttp2(e.target.checked)}
                className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0 mt-0.5"
              />
              <span className="text-xs">
                Negotiate HTTP/2 for the custom handshake. Off pins ALPN to HTTP/1.1, matching the
                native path. Browser presets always use their profile&apos;s own ALPN and ignore this.
              </span>
            </label>
          )}
          <p className="text-xs text-neutral-500">
            Emulates a browser TLS fingerprint via wreq-js (optional dependency, downloaded on first
            use). Takes precedence over &quot;Direct TLS fingerprint&quot;. With a connection proxy,
            wreq-js tunnels it itself and still owns the upstream handshake.
          </p>
        </div>
        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={!formData.name.trim() || !formData.prefix.trim() || !formData.baseUrl.trim() || saving || hasInvalidHeader || (!impersonateHarness && !!testPayloadError)}>
            {saving ? "Saving..." : "Save"}
          </Button>
          <Button onClick={onClose} variant="ghost" fullWidth>
            Cancel
          </Button>
        </div>
        <HeaderFormModal
          isOpen={headerForm.open}
          mode={headerForm.mode}
          initial={headerForm.index != null ? rowsFor(headerForm.target)[headerForm.index] : null}
          existingNames={rowsFor(headerForm.target)
            .filter((_, i) => i !== headerForm.index)
            .map((h) => h.name.trim().toLowerCase())}
          onSubmit={submitHeaderForm}
          onClose={closeHeaderForm}
          showPersist={headerForm.target === "custom"}
          variant={headerForm.target === "rename" ? "rename" : "header"}
        />
      </div>
      <HeaderImportExportModal
        isOpen={importExportOpen}
        onClose={() => setImportExportOpen(false)}
        onImport={handleImportAllHeaders}
        headers={{ requestHeaders: customHeaders, fallbackHeaders, renameHeaders }}
      />
    </Modal>
  );
}

EditCompatibleNodeModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  node: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    prefix: PropTypes.string,
    apiType: PropTypes.string,
    baseUrl: PropTypes.string,
    customHeaders: PropTypes.arrayOf(
      PropTypes.shape({ name: PropTypes.string, value: PropTypes.string, ttlMinutes: PropTypes.number })
    ),
    fallbackHeaders: PropTypes.arrayOf(
      PropTypes.shape({ name: PropTypes.string, value: PropTypes.string })
    ),
    renameHeaders: PropTypes.arrayOf(
      PropTypes.shape({ name: PropTypes.string, value: PropTypes.string })
    ),
    testPayload: PropTypes.object,
    impersonateHarness: PropTypes.string,
    forceTls13Ciphers: PropTypes.bool,
    autoImpersonateUpstream: PropTypes.bool,
  }),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  isAnthropic: PropTypes.bool,
};
