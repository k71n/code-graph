import { Service } from './service'
export function handle(service: Service) {
  return service.list()
}
export function unrelated() {
  return 2
}
