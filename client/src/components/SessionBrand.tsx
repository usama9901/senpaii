// Centered "Senpaii" brand mark shown at the top of full-screen host/student session
// screens (Game PIN, Live/Regular QOD, Live Feedback) — these screens have no
// PublicLayout header, so without this the name disappears once a session starts.
// Not a link: navigating away mid-session would drop the student's/host's socket
// connection, so this is a static mark rather than clickable like the main header.
export default function SessionBrand() {
  return (
    // Safe-area-aware top padding: env(safe-area-inset-top) resolves to 0px on
    // any device without a notch/dynamic-island (so desktop and older phones
    // are unaffected), and adds the real cutout height where one exists,
    // fixing the logo rendering partially hidden behind it on some phones.
    <div
      className="fixed top-0 left-0 right-0 z-10 flex justify-center pt-[calc(1rem+env(safe-area-inset-top,0px))] md:pt-[calc(1.25rem+env(safe-area-inset-top,0px))] pointer-events-none"
    >
      <span className="text-2xl md:text-4xl font-extrabold text-brand-accent">Senpaii</span>
    </div>
  );
}