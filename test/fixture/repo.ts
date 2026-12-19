export interface Repo {
  find(): number
}
export class SqlRepo implements Repo {
  private schema = ''
  get model(): number {
    this.init()
    return 1
  }
  init() {
    this.schema = 'public'
  }
  find() {
    return this.model
  }
}
