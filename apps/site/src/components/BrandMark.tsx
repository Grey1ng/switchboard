import type { SVGProps } from 'react';

export function BrandMark({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      fill="currentColor"
      className={className}
      data-testid="brand-mark"
      aria-hidden={props['aria-label'] ? undefined : true}
      focusable="false"
      {...props}
    >
      <path d="M 52 16 H 176 L 136 56 H 68 A 12 12 0 0 0 56 68 V 136 L 16 176 V 52 A 36 36 0 0 1 52 16 Z" />
      <path d="M 167.3 63.3 A 18 18 0 0 1 192.7 88.7 L 88.7 192.7 A 18 18 0 0 1 63.3 167.3 Z" />
      <path d="M 204 240 H 80 L 120 200 H 188 A 12 12 0 0 0 200 188 V 120 L 240 80 V 204 A 36 36 0 0 1 204 240 Z" />
    </svg>
  );
}
