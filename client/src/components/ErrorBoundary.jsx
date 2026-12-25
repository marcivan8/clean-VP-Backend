import React from 'react';

class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }

    componentDidCatch(error, errorInfo) {
        console.error("ErrorBoundary caught an error", error, errorInfo);
    }

    render() {
        if (this.state.hasError) {
            return (
                <div className="p-4 bg-red-900/50 border border-red-500 rounded text-red-200 text-xs font-mono overflow-auto h-full">
                    <h3>Something went wrong.</h3>
                    <pre>{this.state.error && this.state.error.toString()}</pre>
                </div>
            );
        }

        return this.props.children;
    }
}

/** Recovery boundary for the editor and ROKA chat. A render failure in either
 * surface stays inside that surface and leaves a clear way back to work. */
export class RecoveryErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false };
    }

    static getDerivedStateFromError() {
        return { hasError: true };
    }

    componentDidCatch(error, errorInfo) {
        console.error(`[${this.props.scope || 'App'}] render failed`, error, errorInfo);
    }

    render() {
        if (!this.state.hasError) return this.props.children;
        const french = typeof navigator !== 'undefined' && /^fr(?:[-_]|$)/i.test(navigator.language || '');
        const scope = this.props.scope === 'chat' ? 'chat' : 'editor';
        const title = french
            ? (scope === 'chat' ? 'Le chat ROKA n’a pas pu se charger.' : 'L’éditeur n’a pas pu se charger.')
            : (scope === 'chat' ? 'The ROKA chat could not load.' : 'The editor could not load.');
        return (
            <main role="alert" style={{ minHeight: '100%', display: 'grid', placeItems: 'center', padding: 24, background: '#0a0a0b', color: '#f4f4f5' }}>
                <section style={{ width: 'min(100%, 520px)', padding: 24, borderRadius: 18, border: '1px solid rgba(255,255,255,.14)', background: '#151619', boxShadow: '0 20px 70px rgba(0,0,0,.35)' }}>
                    <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 650 }}>{title}</h1>
                    <p style={{ margin: '0 0 20px', color: '#a1a1aa', lineHeight: 1.55 }}>
                        {french
                            ? 'Votre projet enregistré reste intact. Rechargez cette page ou revenez à vos projets.'
                            : 'Your saved project is still intact. Reload this page or return to your projects.'}
                    </p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                        <button type="button" onClick={() => window.location.reload()} style={{ minHeight: 42, padding: '0 18px', borderRadius: 999, border: 0, background: '#fff', color: '#111', fontWeight: 650, cursor: 'pointer' }}>
                            {french ? 'Recharger' : 'Reload'}
                        </button>
                        <a href="/dashboard" style={{ minHeight: 42, display: 'inline-flex', alignItems: 'center', padding: '0 18px', borderRadius: 999, border: '1px solid rgba(255,255,255,.2)', color: '#f4f4f5', textDecoration: 'none', fontWeight: 600 }}>
                            {french ? 'Retour aux projets' : 'Back to projects'}
                        </a>
                    </div>
                </section>
            </main>
        );
    }
}

export default ErrorBoundary;
