// The left nav's icons (moved out of App.tsx so the POL-1 guide pictures draw the same ones).
export function NavIcon({
  name,
}: {
  name: "import" | "combined" | "coach" | "settings" | "guide";
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      {name === "import" && <path d="M8 3v10M3 8h10" />}
      {name === "combined" && <path d="M3.5 13V8.5M8 13V3M12.5 13V6" />}
      {name === "coach" && <path d="M2 2.5h12v8H8l-4 3v-3H2zM5 6.5h6" />}
      {name === "guide" && (
        <>
          <circle cx="8" cy="8" r="6" />
          <path d="M6.3 6.3a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.4" />
          <circle cx="8" cy="11.6" r=".4" fill="currentColor" />
        </>
      )}
      {name === "settings" && (
        <>
          <path d="M2.5 5h11M2.5 11h11" />
          <circle cx="6" cy="5" r="1.6" fill="currentColor" />
          <circle cx="10.5" cy="11" r="1.6" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
