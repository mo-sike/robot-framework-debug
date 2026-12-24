*** Settings ***
Resource    ${RESOURCES}/shared.resource
Library    Library.py    AS    Alias
Suite Setup    Shared Keyword    one

*** Variables ***
${RESOURCES}    ${CURDIR}/resources
${FROM_SUITE}    value

*** Test Cases ***
Calls
    ${local} =    Set Variable    1
    Own Keyword    ${local}    # use
    ${local} =    Set Variable    2
    Log    ${local}    # again
    own_keyword    again
    shared.Shared Keyword    one
    Given user "Aino" logs in
    Python Keyword
    Renamed In Python
    Alias.Python Keyword    value=${FROM SUITE}[0]
    Run Keyword If    True    Own Keyword
    IF    True    Log    x    ELSE    Shared Keyword    one
    Log    ${from shared.upper()}
    Log    Own Keyword
    FOR    ${item}    IN    a    b
        Log    ${item}    # use
    END
    Run Keyword And Ignore Error    No Such Keyword
    [Teardown]    Deep Keyword

*** Keywords ***
Own Keyword
    [Arguments]    ${argument}=default
    Log    ${argument}    # use
