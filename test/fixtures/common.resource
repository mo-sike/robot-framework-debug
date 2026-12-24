*** Keywords ***
Add One
    [Arguments]    ${number}
    ${sum} =    Evaluate    ${number} + 1
    RETURN    ${sum}

Failing Keyword
    TRY
        Log    before
        Fail    Broken on purpose
    FINALLY
        Log    cleanup
    END
