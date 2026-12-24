*** Settings ***
Library    OperatingSystem

*** Keywords ***
Helper
    No Operation
    File Should Exist    ${CURDIR}/helpers.resource

Helper With Suite Keyword
    Suite Keyword
    Use Tool

The User ${name} Logs In
    Log    ${name}

Pick ${n:\d+} of ${all:\d+}
    Log    ${n}

Broken Helper
    Nowhere Defined    # wrong
