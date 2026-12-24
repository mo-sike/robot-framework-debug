*** Settings ***
Resource     ../common.resource
Library      ../ShopLibrary.py
Test Tags    Smoke

*** Test Cases ***
Handled Then Failed
    [Tags]    slow
    TRY
        Fail    handled
    EXCEPT    handled
        Log    recovered
    END
    Run Keyword And Ignore Error    Fail    ignored
    Outer
    [Teardown]    Fail    from teardown

Unmatched Except
    [Tags]    -smoke
    TRY
        Fail    unmatched
    EXCEPT    something else
        Log    not run
    END

*** Keywords ***
Outer
    IF    ${True}
        Failing Keyword
    END
