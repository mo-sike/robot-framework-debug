*** Test Cases ***
Assign
    ${x} =    Evaluate    1 / 0
    Should Be Equal    ${x}    ${42}

Misspelled
    Lgo    hello
    Log    after

Needs Variable
    ${value} =    Set Variable    wrong
    Should Be Equal    ${value}    right

Loop With Keyword
    FOR    ${i}    IN RANGE    1    3
        Check Item    ${i}
    END

Fixtures
    [Setup]    Fail    in setup
    Log    body
    [Teardown]    Fail    in teardown

Nested
    Run Keyword    Fail    nested
    IF    ${False}    Log    not run    ELSE    Fail    inline

Template
    [Template]    Should Be Equal As Integers
    1    1
    2    3

Handled
    Run Keyword And Ignore Error    Fail    ignored
    Log    after

*** Keywords ***
Check Item
    [Arguments]    ${item}
    Should Be True    ${item} > 1
