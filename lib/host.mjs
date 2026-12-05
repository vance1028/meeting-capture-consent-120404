// 主持人：提交每一路下一段权限、开关录音、查看路由台席（哪路音可用于何种用途）。
export class Host {
  constructor({ consent, policy, ledger }) {
    this.consent = consent
    this.policy = policy
    this.ledger = ledger
  }
  submitGrants(grants, at) {
    for (const g of grants) {
      this.consent.apply({ ...g, effective: g.effective ?? at })
      this.ledger.add('grant.apply', { source: g.source, modes: g.modes, effective: g.effective ?? at, at })
    }
  }
  startRecord(id, at) {
    this.policy.startRecord(id, at)
  }
  stopRecord(id, at) {
    this.policy.stopRecord(id, at)
  }
  routeBoard() {
    return this.policy.routeBoard()
  }
}
