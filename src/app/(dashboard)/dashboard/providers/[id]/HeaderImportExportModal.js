"use client";

import { useState, useRef } from "react";
import PropTypes from "prop-types";
import { Button, Modal } from "@/shared/components";

// Whole-header-set import/export. One JSON document covers all three lists so a
// node's header config can be copied between nodes in a single step.
const SECTIONS = [
  { key: "requestHeaders", label: "Request Headers" },
  { key: "fallbackHeaders", label: "Fallback Headers" },
  { key: "renameHeaders", label: "Rename Headers" },
];

const PLACEHOLDER = `{
  "requestHeaders": [{ "name": "X-Custom", "value": "my-value", "ttlMinutes": 60 }],
  "fallbackHeaders": [{ "name": "X-Fallback", "value": "default" }],
  "renameHeaders": [{ "name": "user-agent", "value": "X-Client" }]
}`;

export default function HeaderImportExportModal({ isOpen, onClose, onImport, headers }) {
  const [mode, setMode] = useState("export");
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState(null);
  const fileInputRef = useRef(null);

  const exportText = JSON.stringify(headers, null, 2);

  const validate = (text) => {
    if (!text.trim()) return { error: "Paste JSON or select a file" };
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return { error: `Invalid JSON: ${e.message}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Expected a JSON object with requestHeaders / fallbackHeaders / renameHeaders" };
    }
    const unknown = Object.keys(parsed).filter((k) => !SECTIONS.some((s) => s.key === k));
    if (unknown.length) {
      return { error: `Unknown key(s): ${unknown.join(", ")}` };
    }
    if (!SECTIONS.some((s) => Array.isArray(parsed[s.key]))) {
      return { error: `At least one of ${SECTIONS.map((s) => s.key).join(", ")} must be an array` };
    }
    for (const section of SECTIONS) {
      const rows = parsed[section.key];
      if (rows === undefined) continue;
      if (!Array.isArray(rows)) return { error: `${section.key} must be an array` };
      for (const [i, row] of rows.entries()) {
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          return { error: `${section.key}[${i}] must be an object` };
        }
        if (typeof row.name !== "string" || !row.name.trim()) {
          return { error: `${section.key}[${i}] needs a non-empty "name"` };
        }
        if (section.key === "renameHeaders") {
          if (typeof row.value !== "string" || !row.value.trim()) {
            return { error: `${section.key}[${i}] needs a non-empty "value" (target header name)` };
          }
        } else if (row.value !== undefined && typeof row.value !== "string") {
          return { error: `${section.key}[${i}].value must be a string` };
        }
      }
    }
    return { data: parsed };
  };

  const handleExport = () => {
    const blob = new Blob([exportText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const stamp = new Date().toISOString().replace(/[.:]/g, "-").slice(0, 19);
    anchor.href = url;
    anchor.download = `9router-headers-${stamp}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    onClose();
  };

  const handleFile = async (event) => {
    const file = event.target.files?.[0];
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      const result = validate(text);
      setImportError(result.error || null);
    } catch (e) {
      setImportError(`Failed to read file: ${e.message}`);
    }
  };

  const handleImport = () => {
    const result = validate(importText);
    if (result.error) {
      setImportError(result.error);
      return;
    }
    onImport(result.data);
    onClose();
  };

  const reset = () => {
    setImportText("");
    setImportError(null);
  };

  return (
    <Modal isOpen={isOpen} title="Import / Export Headers" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <div className="flex gap-2">
          <Button variant={mode === "export" ? "primary" : "ghost"} onClick={() => { setMode("export"); reset(); }}>
            Export
          </Button>
          <Button variant={mode === "import" ? "primary" : "ghost"} onClick={() => { setMode("import"); reset(); }}>
            Import
          </Button>
        </div>

        {mode === "export" ? (
          <>
            <p className="text-sm text-text-muted">
              Downloads all three header lists as one JSON file.
            </p>
            <div className="bg-sidebar rounded p-3 text-xs font-mono overflow-auto max-h-[240px] whitespace-pre">
              {exportText}
            </div>
            <div className="flex gap-2">
              <Button onClick={handleExport} variant="primary" fullWidth>
                Download JSON
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-text-muted">
              Each key present in the JSON replaces that list entirely; omitted keys are left
              untouched. Rename entries use <code>name</code> = From and <code>value</code> = To.
            </p>
            <div className="flex gap-2">
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleFile}
                accept=".json,application/json"
                className="hidden"
              />
              <Button variant="secondary" onClick={() => fileInputRef.current?.click()}>
                Select File
              </Button>
            </div>
            <textarea
              className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[180px] focus:outline-none focus:ring-1 focus:ring-primary"
              spellCheck={false}
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value);
                if (importError) setImportError(validate(e.target.value).error || null);
              }}
              placeholder={PLACEHOLDER}
            />
            {importError && <p className="text-xs text-red-500 break-words">{importError}</p>}
            <div className="flex gap-2">
              <Button onClick={handleImport} variant="primary" fullWidth disabled={!importText.trim() || !!importError}>
                Import
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

HeaderImportExportModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onImport: PropTypes.func.isRequired,
  headers: PropTypes.shape({
    requestHeaders: PropTypes.array.isRequired,
    fallbackHeaders: PropTypes.array.isRequired,
    renameHeaders: PropTypes.array.isRequired,
  }).isRequired,
};
