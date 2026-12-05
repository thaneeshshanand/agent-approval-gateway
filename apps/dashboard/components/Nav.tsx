'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';

import { REVIEW_CHANGED } from '@/components/Review';
import { SUGGESTIONS_CHANGED } from '@/components/Suggestions';
import { usePolling } from '@/lib/usePolling';

const LINKS = [
    { href: '/', label: 'Overview' },
    { href: '/inbox', label: 'Inbox' },
    { href: '/activity', label: 'Activity' },
    { href: '/shadow', label: 'Classifier' },
    { href: '/suggestions', label: 'Suggestions' },
    { href: '/review', label: 'Review' }
];

export function Nav() {
    const pathname = usePathname();
    const { data } = usePolling<{ approvals: unknown[] }>('/api/v1/approvals?status=pending', 3000);
    const pending = data?.approvals.length ?? 0;
    const suggestions = usePolling<{ suggestions: Array<{ dismissed: boolean }> }>('/api/v1/suggestions', 15_000);
    const suggested = suggestions.data?.suggestions.filter(suggestion => !suggestion.dismissed).length ?? 0;
    const refreshSuggestions = suggestions.refresh;
    useEffect(() => {
        const onChanged = () => void refreshSuggestions();
        window.addEventListener(SUGGESTIONS_CHANGED, onChanged);
        return () => window.removeEventListener(SUGGESTIONS_CHANGED, onChanged);
    }, [refreshSuggestions]);

    // How many of today's answers are still to give, if there is anything to review.
    const review = usePolling<{ queue: { target: number; labelledToday: number; waiting: number } }>('/api/v1/review', 30_000);
    const toReview = review.data ? Math.min(review.data.queue.waiting, Math.max(0, review.data.queue.target - review.data.queue.labelledToday)) : 0;
    const refreshReview = review.refresh;
    useEffect(() => {
        const onChanged = () => void refreshReview();
        window.addEventListener(REVIEW_CHANGED, onChanged);
        return () => window.removeEventListener(REVIEW_CHANGED, onChanged);
    }, [refreshReview]);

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
                        {link.href === '/review' && toReview > 0 && (
                            <span className="count" aria-label={`${toReview} to answer today`}>
                                {toReview}
                            </span>
                        )}
                        {link.href === '/suggestions' && suggested > 0 && (
                            <span className="count" aria-label={`${suggested} open`}>
                                {suggested}
                            </span>
                        )}
                    </Link>
                ))}
            </nav>
        </header>
    );
}
