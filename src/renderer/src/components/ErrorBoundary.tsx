import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/** 全域錯誤邊界：避免單一元件例外造成整頁白屏，提供一鍵重試與回首頁 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary] 捕捉到未處理的介面錯誤：', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="boot" style={{ padding: 32, textAlign: 'center' }}>
        <div className="boot-logo">!</div>
        <h2 style={{ margin: '6px 0 0', fontSize: 18 }}>介面發生意外錯誤</h2>
        <p style={{ maxWidth: 520, color: 'var(--text-2)', fontSize: 13, lineHeight: 1.6 }}>
          {this.state.error.message || '未知錯誤'}
        </p>
        <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              this.setState({ error: null })
              window.location.hash = '#/'
            }}
          >
            回到首頁
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => window.location.reload()}
          >
            重新整理頁面
          </button>
        </div>
      </div>
    )
  }
}
