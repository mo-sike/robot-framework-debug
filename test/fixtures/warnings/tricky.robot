*** Comments ***
Anything Goes    here

*** Settings ***
Library    Collections
Library    ${CURDIR}/lib/Tools.py    WITH NAME    Kit
Resource    parts/helpers.resource
Suite Setup    Run Keywords    Log    a    AND    Helper With Suite Keyword
Test Setup    NONE
Test Teardown    Not A Teardown    # wrong

*** Variables ***
${NAME}    Log
@{RETRY}    2x    1ms

*** Test Cases ***
Valid Calls
    log    x
    L O G    x
    lo_g    x
    BuiltIn.Log    x
    Kit.Use Tool
    use_tool
    Given helper
    And The User "Aino" Logs In
    then The User ${NAME} Logs In
    Pick 3 of 10
    Helpers.Helper
    Run Keyword    ${NAME}    x
    ${list} =    Create List    1    2
    Append To List    ${list}    3
    ${a}    ${b} =    Create List    1
    # comment
    ...    2    # comment
    Log
    ...    Not A Keyword
    Run Keyword If    ${True}    Log    1    ELSE IF    ${True}    Helper    ELSE    No Operation
    Run Keywords    Log    a    AND    Helper    AND    No Operation
    Run Keywords    Helper    No Operation
    Wait Until Keyword Succeeds    2x    1ms    Log    Not A Keyword
    Wait Until Keyword Succeeds    @{RETRY}    Log    x
    Run Keyword And Expect Error    *    Fail    Not A Keyword
    Repeat Keyword    2 times    Log    x
    ${x} =    IF    True    Set Variable    1    ELSE    Set Variable    2
    IF    True    Log    x    ELSE    Helper
    FOR    ${item}    IN    Not    Keywords
        Log    ${item}
    END
    TRY
        Fail    x
    EXCEPT    Not A Keyword    x    AS    ${error}
        Log    ${error}
    FINALLY
        No Operation
    END
    WHILE    False
        BREAK
    END
    [Teardown]    Log    x

Templated
    [Template]    Should Be Equal
    Not A Keyword    Not A Keyword
    x    x

Template With Arguments
    [Template]    The User ${name} Logs In
    Aino
    Matti

Mistake In Setup
    [Setup]    Wrong Setup    # wrong
    No Operation

Mistakes
    Loog    x    # wrong
    ${x} =    Gte Tool    # wrong
    Kit.Missing    # wrong
    Given Unknown Thing    # wrong
    Run Keyword If    ${True}    Wrong In If    ELSE    Log    x    # wrong
    Run Keywords    Log    a    AND    Wrong In Keywords    # wrong
    Wait Until Keyword Succeeds    1x    1ms    Wrong In Wait    # wrong
    Run Keyword And Ignore Error    Wrong In Ignore    # wrong
    IF    True    Wrong In Inline If    # wrong
    FOR    ${item}    IN    a
        Wrong In Loop    # wrong
    END

*** Keywords ***
Suite Keyword
    [Arguments]    ${x}=1
    RETURN    ${x}

Own Keyword
    Wrong In Keyword    # wrong
    [Teardown]    NONE
