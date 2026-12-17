import { Component, input } from '@angular/core';
import type { TraceNode } from '@tuplegate/core';

@Component({
  selector: 'tg-trace',
  template: `
    <div class="row" [class.yes]="node().allowed">
      <span class="mark" [attr.aria-label]="node().allowed ? 'holds' : 'does not hold'">
        {{ node().allowed ? '✓' : '×' }}
      </span>
      <code [class.operator]="operators.has(node().kind)">{{ node().label }}</code>
      @if (node().note) {
        <small>{{ node().note }}</small>
      }
    </div>
    @if (node().children.length) {
      <ul>
        @for (child of node().children; track $index) {
          <li><tg-trace [node]="child" /></li>
        }
      </ul>
    }
  `,
  styles: `
    .row {
      display: flex;
      gap: 0.5rem;
      align-items: baseline;
      padding: 0.15rem 0;
      color: var(--muted);
    }
    .yes {
      color: var(--ink);
    }
    .mark {
      width: 1ch;
      font-weight: 700;
      color: var(--no);
    }
    .yes .mark {
      color: var(--yes);
    }
    .operator {
      font-family: var(--sans);
      font-style: italic;
    }
    small {
      color: var(--muted);
    }
    ul {
      list-style: none;
      margin: 0 0 0 0.45rem;
      padding-left: 1rem;
      border-left: 1px solid var(--line);
    }
  `,
})
export class Trace {
  readonly node = input.required<TraceNode>();
  protected readonly operators = new Set(['union', 'intersection', 'exclusion', 'arrow']);
}
