// Error boundary for the drama studio / production dialog: a render
// crash in one panel must not take the whole page (and the user's
// in-progress 短剧） down with it. The workspace is persisted
// continuously, so "重新打开" remounts and restores the exact step;
// background generation jobs keep running server-side either way.

import { Component, type ReactNode } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { recordCrashError } from "./crash-log";

interface Props {
  /** What crashed, in user words （短剧工作台 / 生产对话框）. */
  label: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
  /** Bumped on retry to remount children from scratch. */
  epoch: number;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, epoch: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  override componentDidCatch(error: Error) {
    // Keep the real cause in the console for diagnosis; the UI shows
    // a recoverable state instead of a blank/crashed page.
    console.error(`[${this.props.label}] render crash`, error);
    recordCrashError(`${this.props.label} render crash: ${error.message}`);
  }

  override render() {
    if (!this.state.error) {
      return <div key={this.state.epoch} className="contents">{this.props.children}</div>;
    }
    return (
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
        <div className="glass w-full max-w-sm rounded-3xl px-5 py-5 text-center">
          <TriangleAlert size={26} className="mx-auto text-[var(--danger)]" />
          <p className="mt-3 font-semibold">{this.props.label}界面出错了</p>
          <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
            进度已经保存，后台生成还在继续跑，不会清理。
            点重新打开就回到原来的界面和步骤，已生成的不重跑。
          </p>
          <p className="mt-2 break-words text-xs text-[var(--error-text)]">
            {this.state.error.message}
          </p>
          <button
            type="button"
            aria-label={`重新打开${this.props.label}`}
            onClick={() =>
              this.setState((s) => ({ error: null, epoch: s.epoch + 1 }))
            }
            className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] text-sm font-semibold text-[var(--on-accent)]"
          >
            <RefreshCw size={15} /> 重新打开，回到原来的界面
          </button>
        </div>
      </div>
    );
  }
}
