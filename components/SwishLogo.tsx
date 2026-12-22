// Official Swish logo (public/swish-logo.png). Keep proportions; do not recolor.
export default function SwishLogo({ className = 'h-8 w-auto' }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src="/swish-logo.png" alt="Swish" className={className} draggable={false} />
  );
}
