import React from "react";
import { SOCIAL_LINKS } from "../content/social.js";

const ICONS = {
  facebook: "M13.5 21v-7.5h2.5l.4-3h-2.9V8.6c0-.9.3-1.5 1.5-1.5h1.5V4.4c-.3 0-1.2-.1-2.2-.1-2.2 0-3.7 1.3-3.7 3.8v2.4H8v3h2.5V21h3z",
  linkedin: "M6.9 8.5H4V20h2.9V8.5zM5.4 4a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM20 13.4c0-3-1.6-4.6-3.9-4.6-1.6 0-2.5.9-3 1.6V8.5h-2.8V20h2.9v-5.7c0-1.5.3-2.9 2.1-2.9 1.8 0 1.8 1.7 1.8 3V20H20v-6.6z",
  x: "M17.8 3H21l-7 8 8.2 10h-6.4l-5-6.1L5 21H1.8l7.5-8.6L1.5 3H8l4.5 5.6L17.8 3zm-1.1 16h1.8L7.4 4.9H5.5L16.7 19z",
};

// Footer row of the official CYR social profiles, for cross traffic.
export default function SocialLinks({ style }) {
  if (!SOCIAL_LINKS.length) return null;
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", ...style }}>
      <span className="cyr-social-label" style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase", color: "#FFE29A" }}>
        Follow the record
      </span>
      {SOCIAL_LINKS.map(s => (
        <a key={s.key} href={s.href} target="_blank" rel="noopener noreferrer me"
           aria-label={`Check Your Representative on ${s.label}`} title={s.label}
           className="cyr-social-link">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor"><path d={ICONS[s.key]} /></svg>
          <span>{s.label}</span>
        </a>
      ))}
    </div>
  );
}
