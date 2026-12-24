*** Settings ***
Resource    shared.resource

*** Keywords ***
Deep Keyword
    No Operation

User "${name}" logs in
    Log    ${name}
