import { Repo } from './repo'
export class Service {
  constructor(private repo: Repo) {}
  list() {
    return this.repo.find()
  }
}
