package agentos.expense
import rego.v1

default decision := {"decision":"deny","reason":"invalid facts","version":"expense-v1"}

valid if {
    input.invoice_ok == true
    input.duplicate == false
    input.evidence_ok == true
    is_number(input.amount)
    is_number(input.remaining)
    input.amount > 0
    input.amount <= input.remaining
}
decision := {"decision":"approval_required","reason":"manager approval needed","version":"expense-v1"} if {
    valid
    input.amount > 500
}
decision := {"decision":"allow","reason":"low amount","version":"expense-v1"} if {
    valid
    input.amount <= 500
}
