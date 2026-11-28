import React from "react";

/**
 * Vibed primary action / glass / ghost button.
 * Landing-page primary action, with compact variants for studio toolbars.
 */
export function Button({
  children,
  variant = "primary",
  size = "md",
  iconLeft = null,
  iconRight = null,
  disabled = false,
  full = false,
  type = "button",
  className = "",
  onKeyDown: onButtonKeyDown,
  onKeyUp: onButtonKeyUp,
  onBlur: onButtonBlur,
  onMouseEnter: onButtonMouseEnter,
  onMouseLeave: onButtonMouseLeave,
  onMouseDown: onButtonMouseDown,
  onMouseUp: onButtonMouseUp,
  style = {},
  ...rest
}) {
  const sizes = {
    sm: { padding: "6px 12px", fontSize: 12 },
    md: { padding: "9px 16px", fontSize: 13 },
    lg: { padding: "12px 22px", fontSize: 14 },
  };

  const base = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    fontFamily: "var(--f-sans)",
    fontWeight: 700,
    lineHeight: 1,
    border: "1px solid transparent",
    borderRadius: 999,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.45 : 1,
    width: full ? "100%" : "auto",
    transition:
      "transform var(--dur-base) var(--ease-out), box-shadow var(--dur-base) var(--ease-out), border-color var(--dur-base) var(--ease-out), background var(--dur-base) var(--ease-out)",
    ...sizes[size],
  };

  const variants = {
    primary: {
      color: "var(--ds-action-primary-fg)",
      background: "var(--ds-action-primary-bg)",
      boxShadow: "0 12px 30px -12px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.95)",
    },
    glass: {
      color: "var(--text-strong)",
      background: "var(--surface-card-strong)",
      borderColor: "var(--border-hairline)",
      backdropFilter: "var(--blur-glass)",
      WebkitBackdropFilter: "var(--blur-glass)",
      boxShadow: "var(--shadow-glass-top)",
    },
    ghost: {
      color: "var(--text-strong)",
      background: "rgba(255,255,255,0.07)",
      borderColor: "rgba(255,255,255,0.13)",
    },
    danger: {
      color: "#fff",
      background: "var(--danger)",
      boxShadow: "0 0 20px rgba(251,106,106,0.25)",
    },
  };

  const [hover, setHover] = React.useState(false);
  const [press, setPress] = React.useState(false);

  const hoverFx = !disabled && hover
    ? variant === "primary"
      ? { background: "var(--ds-action-primary-hover)", boxShadow: "0 20px 42px -14px rgba(0,0,0,0.78), inset 0 1px 0 #fff", transform: press ? "scale(0.99)" : "translateY(-2px)" }
      : variant === "ghost"
      ? { color: "var(--text-strong)", background: "rgba(255,255,255,0.13)", borderColor: "rgba(255,255,255,0.24)", transform: press ? "scale(0.99)" : "translateY(-2px)" }
      : { borderColor: "var(--border-strong)", boxShadow: "var(--shadow-lg), var(--glow-cyan-soft), var(--shadow-glass-top)", transform: press ? "scale(0.99)" : "translateY(-1px)" }
    : {};

  return (
    <button
      type={type}
      disabled={disabled}
      className={`ds-button ${className}`.trim()}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") setPress(true);
        onButtonKeyDown?.(event);
      }}
      onKeyUp={(event) => {
        if (event.key === "Enter" || event.key === " ") setPress(false);
        onButtonKeyUp?.(event);
      }}
      onBlur={(event) => { setPress(false); onButtonBlur?.(event); }}
      onMouseEnter={(event) => { setHover(true); onButtonMouseEnter?.(event); }}
      onMouseLeave={(event) => { setHover(false); setPress(false); onButtonMouseLeave?.(event); }}
      onMouseDown={(event) => { setPress(true); onButtonMouseDown?.(event); }}
      onMouseUp={(event) => { setPress(false); onButtonMouseUp?.(event); }}
      style={{ ...base, ...(variants[variant] || variants.primary), ...hoverFx, ...style }}
      {...rest}
    >
      {iconLeft}
      {children}
      {iconRight}
    </button>
  );
}
