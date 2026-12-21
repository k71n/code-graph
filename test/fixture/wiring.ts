export function handler() {
  return 1
}
export const table = [['GET', handler]] as const
export function dispatch() {
  for (const [, run] of table) return run()
}
export function save() {}
export function form(props: { onSubmit: () => void }) {
  props.onSubmit()
}
export function page() {
  form({ onSubmit: save })
}
export function each(x: number) {
  return x
}
export function mapAll() {
  return [1].map(each)
}
export class Guarded {
  private allowed: string[] = []
  check(role: string) {
    if (!this.allowed.includes(role)) {
      throw new Error('forbidden')
    }
  }
}
export class Special extends Guarded {
  check(role: string) {
    super.check(role)
  }
}
export function run(g: Guarded) {
  g.check('admin')
}
export class Base {
  constructor(public name: string) {}
}
export class Child extends Base {
  constructor() {
    super('child')
  }
}

declare function onCall(fn: () => void): unknown;
declare function httpsCallable(functions: unknown, name: string): () => void;
export const removeThing = onCall(() => {});
export function removeClient() { return httpsCallable(null, 'removeThing'); }
