import type { SVGProps } from 'react'

/** Gmail's multicolour mark, from the Penpot "Check your email" board. */
export function BrandGmailIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 20 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path
        fill="#4285f4"
        d="M4.55 15.92V7.72L2.15 5.4L0 4.1v10.37c0 .8.61 1.45 1.36 1.45h3.19Z"
      />
      <path
        fill="#34a853"
        d="M15.45 15.92h3.19c.75 0 1.36-.65 1.36-1.45V4.1l-2.43 1.48-2.12 2.14v8.2Z"
      />
      <path
        fill="#ea4335"
        d="M4.55 7.72 4.22 4.52l.33-3.07L10 5.79l5.45-4.34.37 2.9-.37 3.37L10 12.06Z"
      />
      <path
        fill="#fbbc04"
        d="M15.45 1.45v6.27L20 4.1V2.17c0-1.78-1.93-2.81-3.27-1.73l-1.28 1.01Z"
      />
      <path
        fill="#c5221f"
        d="m0 4.1 2.09 1.67 2.46 1.95V1.45L3.27.44C1.92-.64 0 .39 0 2.17V4.1Z"
      />
    </svg>
  )
}
