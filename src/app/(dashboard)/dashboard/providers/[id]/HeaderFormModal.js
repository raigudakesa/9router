"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import { Button, Input, Modal, Toggle } from "@/shared/components";

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const DEFAULTS = { name: "", value: "", ttlMinutes: null };

export default function HeaderFormModal({ isOpen, mode, initial, existingNames = [], onSubmit, onClose, showPersist = true, variant = "header" }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [persist, setPersist] = useState(false);
  const [minutes, setMinutes] = useState("");

  useEffect(() => {
    if (!isOpen) return;
    const src = initial || DEFAULTS;
    /* eslint-disable react-hooks/set-state-in-effect */
    setName(src.name || "");
    setValue(src.value || "");
    const ttl = src.ttlMinutes;
    setPersist(ttl !== null && ttl !== undefined);
    setMinutes(ttl === null || ttl === undefined ? "" : String(ttl));
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [isOpen, initial]);

  const isRename = variant === "rename";
  const trimmedName = name.trim();
  const trimmedValue = value.trim();
  const nameInvalid = trimmedName !== "" && !HEADER_NAME_RE.test(trimmedName);
  const valueInvalid = isRename && trimmedValue !== "" && !HEADER_NAME_RE.test(trimmedValue);
  const duplicate = trimmedName !== "" && existingNames.includes(trimmedName.toLowerCase());
  const minutesInvalid = persist && minutes !== "" && (!/^\d+$/.test(minutes) || Number(minutes) < 0);
  const canSave = trimmedName !== "" && trimmedValue !== "" && !nameInvalid && !valueInvalid && !minutesInvalid;
  const title = isRename
    ? (mode === "edit" ? "Edit Rename" : "Add Rename")
    : (mode === "edit" ? "Edit Header" : "Add Header");

  const handleSubmit = () => {
    if (!canSave) return;
    let ttlMinutes = null;
    if (showPersist && persist) ttlMinutes = minutes === "" ? 0 : Number(minutes);
    onSubmit(isRename ? { name: trimmedName, value: trimmedValue } : { name: trimmedName, value, ttlMinutes });
  };

  return (
    // Correct stacking above the parent modal relies on DOM order: this popup
    // renders inside the parent modal's children, so it naturally paints on top.
    // The parent also passes disableEscape / closeOnOverlay={false} while this
    // popup is open, so it doesn't intercept escape/overlay clicks meant for us.
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      closeOnOverlay={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={!canSave}>Save</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Input
          label={isRename ? "From (current name)" : "Name"}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={isRename ? "user-agent" : "Header-Name"}
          error={nameInvalid
            ? "Invalid header name"
            : (duplicate && !isRename ? "A header with this name already exists (will replace it)" : undefined)}
        />
        <Input
          label={isRename ? "To (name sent upstream)" : "Value"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={isRename ? "User-Agent" : "value or sess_{ralpha_num:26}"}
          error={valueInvalid ? "Invalid header name" : undefined}
          hint={isRename
            ? "Rewrites the header name on the request. Matching is case-insensitive; the To spelling is what upstream receives, so user-agent → User-Agent only fixes casing, while user-agent → X-Client renames it."
            : "Dynamic tags {ralpha|lalpha|ualpha|num|symbol[_...][:length]}, {opencode_session}, copy via {header:Other}, forward a client request header via {forward:Header-Name} (header is omitted when the source is missing/empty), or {remove} to delete a preset. Host and Connection are sent as entered; Content-Length accepts the name only — its value always matches the body actually sent."}
        />
        {showPersist && (
          <Toggle checked={persist} onChange={setPersist} label="Persist (reuse value per connection)" />
        )}
        {showPersist && persist && (
          <Input
            label="Minutes (0 = permanent until restart)"
            type="number"
            min="0"
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            placeholder="0"
            error={minutesInvalid ? "Enter a non-negative whole number" : undefined}
          />
        )}
      </div>
    </Modal>
  );
}

HeaderFormModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  mode: PropTypes.oneOf(["add", "edit"]).isRequired,
  initial: PropTypes.shape({ name: PropTypes.string, value: PropTypes.string, ttlMinutes: PropTypes.number }),
  existingNames: PropTypes.arrayOf(PropTypes.string),
  onSubmit: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  showPersist: PropTypes.bool,
  variant: PropTypes.oneOf(["header", "rename"]),
};
