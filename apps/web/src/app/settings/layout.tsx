'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';

const PAGES = [
  { href: '/settings/calls', label: 'Calls' },
  { href: '/settings/sessions', label: 'Sessions' },
] as const;

/** The user's own settings, one page each, with a way between them. */
export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();

  return (
    <div className="container mx-auto max-w-2xl space-y-6 py-8">
      <nav aria-label="Settings" className="flex gap-2 border-b pb-2">
        {PAGES.map((page) => {
          const current = pathname === page.href;
          return (
            <Link
              key={page.href}
              href={page.href}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'rounded-md px-3 py-1.5 text-sm transition-colors',
                current
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {page.label}
            </Link>
          );
        })}
      </nav>
      {children}
    </div>
  );
}
