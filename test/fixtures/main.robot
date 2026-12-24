*** Settings ***
Resource          common.resource
Suite Setup       Log    suite setup

*** Variables ***
${SUITE VAR}      from suite
&{PERSON}         name=Aino    age=${30}

*** Test Cases ***
Simple
    [Documentation]    Breakpoints, stepping and variables
    ${x} =    Set Variable    ${41}
    ${result} =    Add One
    ...    ${x}
    Should Be Equal    ${result}    ${42}
    Log    done

Loop
    FOR    ${i}    IN RANGE    5
        Log    round ${i}
    END
    IF    ${False}
        Log    never
    ELSE
        Log    otherwise
    END

Handled Failures
    Run Keyword And Ignore Error    Fail    ignored
    TRY
        Fail    caught
    EXCEPT    caught
        Log    recovered
    END

Unhandled Failure
    Failing Keyword

Uses Timeout
    [Timeout]    1 second
    Log    slow human
    Run Keyword    Log    nested
    Log    end

Noisy
    Evaluate    print('ünicode from python')
    Evaluate    __import__('os').system('echo from child process')

Long Running
    Sleep    30s
    [Teardown]    Log    teardown was run
