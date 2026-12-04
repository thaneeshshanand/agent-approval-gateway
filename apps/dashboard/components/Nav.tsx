'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { usePolling } from '@/lib/usePolling';

const LINKS = [
    { href: '/', label: 'Overview' },
    { href: '/inbox', label: 'Inbox' },
    { href: '/activity', label: 'Activity' },
    { href: '/shadow', label: 'Shadow mode' }
];

export function Nav() {
    const pathname = usePathname();
    const { data } = usePolling<{ approvals: unknown[] }>('/api/v1/approvals?status=pending', 3000);
    const pending = data?.approvals.length ?? 0;

    return (
        <header className="topbar">
            <Link href="/" className="brand">
                Approval Gateway
            </Link>
            <nav className="nav" aria-label="Main">
                {LINKS.map(link => (
                    <Link key={link.href} href={link.href} aria-current={pathname === link.href ? 'page' : undefined}>
                        {link.label}
                        {link.href === '/inbox' && pending > 0 && (
                            <span className="count" aria-label={`${pending} waiting`}>
                                {pending}
                            </span>
                        )}
                    </Link>
                ))}
            </nav>
        </header>
    );
}
