*** Settings ***
Suite Setup    Broken Setup

*** Test Cases ***
Never Run
    Log    not run

*** Keywords ***
Broken Setup
    Fail    setup is broken
