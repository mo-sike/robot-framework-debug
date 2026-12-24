*** Settings ***
Resource    deep.resource

*** Variables ***
${FROM SHARED}    value

*** Keywords ***
Shared Keyword
    [Arguments]    ${value}
    Log    ${value}
